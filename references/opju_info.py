#!/usr/bin/env python3
"""Inspect Origin OPJU metadata and embedded PNG previews without Origin."""

import argparse
import json
import math
import mmap
import re
import struct
import sys
from pathlib import Path


FILE_HEADER = re.compile(rb"CPYUA ([0-9]+\.[0-9]+) ([0-9]+)\r?\n")
PREVIEW_MARKER = b"PrvwOPJU"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PROJECT_MARKERS = (b"ResultsLog", b"FolderLastUsed", b"<OriginStorage")

# Page records observed in the local samples include a length byte covering
# two NULs and the short name, followed by 90 0C (graph) or 91 0C (book).
PAGE_NAME = re.compile(
    rb"\x80(?:[\x01-\x7f]|[\x80-\xff][\x01-\x7f])(?P<size>[\x03-\x41])"
    rb"\x00\x00(?P<name>[A-Za-z_][A-Za-z0-9_]{0,62})(?P<kind>[\x90\x91])\x0c"
)
SHORT_NAME = re.compile(
    rb"[\x80-\x9f](?P<size>[\x01-\x7f])"
    rb"(?P<name>Book[0-9]+_[A-Za-z][A-Za-z0-9_]*|Sheet[0-9]+|VM[0-9]+(?:__[0-9]+)?)"
)
TEXT_CHAR = (
    rb"(?:[\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|\xe0[\xa0-\xbf][\x80-\xbf]"
    rb"|[\xe1-\xec\xee-\xef][\x80-\xbf]{2}|\xed[\x80-\x9f][\x80-\xbf]"
    rb"|\xf0[\x90-\xbf][\x80-\xbf]{2}|[\xf1-\xf3][\x80-\xbf]{3}"
    rb"|\xf4[\x80-\x8f][\x80-\xbf]{2})"
)
TEXT_RUN = re.compile(TEXT_CHAR + rb"{8,}")
XML_PREFIX = re.compile(rb"<OriginStorage(?=[\s/>])" + TEXT_CHAR + rb"{0,240}")


class FormatError(ValueError):
    """An OPJU structure is invalid or has an unrecognized layout."""


def read_header(data):
    header = FILE_HEADER.match(data, 0, min(len(data), 128))
    if header is None:
        raise FormatError("找不到有效的 CPYUA OPJU 文件头")

    marker = data.find(PREVIEW_MARKER, header.end())
    while marker != -1:
        block = marker + 16
        if block + 5 <= len(data):
            size = struct.unpack_from("<I", data, block)[0]
            payload = block + 5
            end = payload + size
            if (size >= 0x23 and end + 6 <= len(data)
                    and data[block + 4] == 0x0A
                    and data[end:end + 6] == b"\n\x00\x00\x00\x00\n"):
                version = struct.unpack_from("<d", data, payload + 0x1B)[0]
                if math.isfinite(version) and version > 0:
                    return {
                        "raw_header": header.group().rstrip(b"\r\n").decode("ascii"),
                        "format_version_token": header[1].decode("ascii"),
                        "header_build_token": header[2].decode("ascii"),
                        "origin_version": f"{version:.6f}",
                        "preview_marker_offset": marker,
                        "global_header_offset": block,
                        "global_header_payload_offset": payload,
                        "global_header_payload_bytes": size,
                        "object_stream_offset": end + 6,
                        "preview_index_offset": struct.unpack_from("<Q", data, marker + 8)[0],
                    }, header.end()
        marker = data.find(PREVIEW_MARKER, marker + len(PREVIEW_MARKER))

    raise FormatError("找不到带有效全局头的 PrvwOPJU 标记")


def png_dimensions(data, offset, length):
    end = offset + length
    if length < 45 or data[offset:offset + 8] != PNG_SIGNATURE:
        raise FormatError(f"偏移 {offset} 处没有有效的 PNG 签名或长度")
    if data[offset + 8:offset + 16] != b"\x00\x00\x00\x0dIHDR":
        raise FormatError(f"偏移 {offset} 处的 PNG 缺少 IHDR")
    width, height = struct.unpack_from(">II", data, offset + 16)
    if not (0 < width < 2**31 and 0 < height < 2**31):
        raise FormatError(f"偏移 {offset} 处的 PNG 尺寸无效")

    cursor = offset + 8
    has_image_data = False
    while cursor + 12 <= end:
        size, kind = struct.unpack_from(">I4s", data, cursor)
        cursor += 12 + size
        if cursor > end:
            break
        if kind == b"IDAT":
            has_image_data = True
        if kind == b"IEND":
            if size == 0 and cursor == end and has_image_data:
                return width, height
            break
    raise FormatError(f"偏移 {offset} 处的 PNG 分块与索引长度不符")


def read_previews(data, index, body_start):
    if index == 0:
        return None, []
    if index < body_start or index + 16 > len(data):
        raise FormatError(f"预览索引偏移 {index} 超出有效范围")
    count, reserved, table_size = struct.unpack_from("<QII", data, index)
    index_end = index + 16 + table_size
    if table_size != 16 * count or index_end > len(data):
        raise FormatError("预览索引的条目数或表长度无效")

    previews = []
    for number in range(count):
        offset, length = struct.unpack_from("<QQ", data, index + 16 + 16 * number)
        end = offset + length
        if offset < body_start or end > len(data) or (offset < index_end and end > index):
            raise FormatError(f"第 {number + 1} 个预览的起止位置无效")
        width, height = png_dimensions(data, offset, length)
        previews.append({
            "index": number + 1,
            "offset": offset,
            "length": length,
            "width": width,
            "height": height,
        })
    return {"table_bytes": table_size, "reserved": reserved}, previews


def object_regions(file_size, start, index, index_info, previews):
    excluded = [(p["offset"], p["offset"] + p["length"]) for p in previews]
    if index_info is not None:
        excluded.append((index, index + 16 + index_info["table_bytes"]))
    for left, right in sorted(excluded):
        if start < left:
            yield start, left
        start = max(start, right)
    if start < file_size:
        yield start, file_size


def scan_objects(data, regions, include_xml):
    names = {key: {} for key in ("workbooks", "graphs", "worksheets", "dataset_names", "vm_names")}
    markers = {marker.decode("ascii"): [] for marker in PROJECT_MARKERS}
    snippets = []
    for start, end in regions:
        for match in PAGE_NAME.finditer(data, start, end):
            name = match["name"]
            if match["size"][0] == len(name) + 2:
                kind = "graphs" if match["kind"] == b"\x90" else "workbooks"
                names[kind].setdefault(name.decode("ascii"), []).append(match.start("name"))
        for match in SHORT_NAME.finditer(data, start, end):
            name = match["name"]
            if match["size"][0] != len(name):
                continue
            if name.startswith(b"Book"):
                kind = "dataset_names"
            elif name.startswith(b"Sheet"):
                kind = "worksheets"
            else:
                kind = "vm_names"
            names[kind].setdefault(name.decode("ascii"), []).append(match.start("name"))
        for marker in PROJECT_MARKERS:
            offsets = markers[marker.decode("ascii")]
            offset = data.find(marker, start, end)
            while offset != -1:
                offsets.append(offset)
                if include_xml and marker == b"<OriginStorage":
                    match = XML_PREFIX.match(data, offset, end)
                    if match is not None:
                        snippets.append({"offset": offset, "text": match.group().decode("utf-8")})
                offset = data.find(marker, offset + len(marker), end)
    return names, markers, snippets


def scan_strings(data, regions):
    for start, end in regions:
        for match in TEXT_RUN.finditer(data, start, end):
            raw = match.group()
            trimmed = raw.lstrip(b" ")
            value = trimmed.rstrip(b" ").decode("utf-8")
            if len(value) >= 8 and value.isprintable() and sum(c.isalpha() for c in value) >= 4:
                yield {"offset": match.start() + len(raw) - len(trimmed), "text": value}


def extract_previews(data, previews, directory, stem):
    if not previews:
        return
    paths = [directory / f"{stem}-preview-{p['index']:03d}.png" for p in previews]
    for path in paths:
        if path.exists():
            raise FileExistsError(f"预览输出已存在：{path}")
    directory.mkdir(parents=True, exist_ok=True)
    for preview, path in zip(previews, paths):
        offset = preview["offset"]
        with path.open("xb") as output:
            output.write(data[offset:offset + preview["length"]])
        preview["extracted_to"] = str(path)


def inspect_file(path, include_strings=False, include_xml=False, preview_directory=None):
    with path.open("rb") as source:
        if not source.read(1):
            raise FormatError("文件为空")
        with mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
            header, line_end = read_header(data)
            index = header["preview_index_offset"]
            body_start = header["object_stream_offset"]
            result = {"file": str(path), "size_bytes": len(data), **header}
            try:
                index_info, previews = read_previews(data, index, body_start)
            except FormatError as exc:
                result.update(preview_status="invalid", preview_error=str(exc))
                index_info, previews = None, []
            else:
                result["preview_status"] = "present" if index else "absent"
            result.update(
                preview_index=index_info,
                preview_count=None if result["preview_status"] == "invalid" else len(previews),
                previews=previews,
            )
            regions = list(object_regions(len(data), body_start, index, index_info, previews))
            names, markers, excerpts = scan_objects(data, regions, include_xml)
            result.update(object_name_candidates=names, project_marker_offsets=markers)
            if include_xml:
                result["origin_storage_text_candidates"] = excerpts
            if include_strings:
                preamble = (line_end, header["preview_marker_offset"])
                result["utf8_text_candidates"] = list(scan_strings(data, [preamble, *regions]))
            if preview_directory is not None:
                if result["preview_status"] == "invalid":
                    raise FormatError(result["preview_error"])
                extract_previews(data, previews, preview_directory, path.stem)
            return result


def main():
    parser = argparse.ArgumentParser(description="读取 Origin OPJU 文件信息并输出 JSON。所有偏移从 0 开始。")
    parser.add_argument("file", type=Path, help="OPJU 文件路径，也可传入脚本同目录中的文件名")
    parser.add_argument("--strings", action="store_true", help="包含可读 UTF-8 文本候选及偏移")
    parser.add_argument("--xml", action="store_true", help="包含 OriginStorage 可读文本片段")
    parser.add_argument("--extract-previews", type=Path, metavar="DIR", help="将索引中的 PNG 预览保存到指定目录")
    args = parser.parse_args()
    path = args.file
    if path == Path(path.name) and not path.is_absolute() and not path.exists():
        path = Path(__file__).resolve().parent / path

    try:
        result = inspect_file(path, args.strings, args.xml, args.extract_previews)
    except (FormatError, OSError) as exc:
        parser.exit(1, f"{parser.prog}: {exc}\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
