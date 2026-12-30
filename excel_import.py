"""Convert bounded Excel worksheets to the existing CSV ingestion format."""

import csv
import io
import posixpath
import re
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

SHEET = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def workbook_csv(content, max_bytes, max_rows):
    try:
        with ZipFile(io.BytesIO(content)) as archive:
            def xml(name):
                if archive.getinfo(name).file_size > max_bytes:
                    raise ValueError("An Excel worksheet exceeds the supported size.")
                raw = archive.read(name)
                if b"<!DOCTYPE" in raw.upper() or b"\x00" in raw:
                    raise ValueError("Choose a standard UTF-8 Excel workbook.")
                return ET.fromstring(raw)

            workbook = xml("xl/workbook.xml")
            relations = {item.get("Id"): item.get("Target", "") for item in xml("xl/_rels/workbook.xml.rels")}
            sheets = workbook.findall(f".//{SHEET}sheet")
            if not 1 <= len(sheets) <= 8:
                raise ValueError("Use an Excel workbook containing one to eight worksheets.")
            strings = []
            if "xl/sharedStrings.xml" in archive.namelist():
                strings = ["".join(text.text or "" for text in node.iter(f"{SHEET}t"))
                           for node in xml("xl/sharedStrings.xml").findall(f"{SHEET}si")]
            files, remaining = [], max_bytes
            for sheet in sheets:
                target = relations[sheet.attrib[RID]]
                name = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
                if not name.startswith("xl/worksheets/"):
                    raise ValueError("Only standard local Excel worksheets are supported.")
                records = xml(name).findall(f".//{SHEET}row")
                if not 1 <= len(records) <= max_rows + 1:
                    raise ValueError("Each worksheet needs a header row and at most 100,000 data rows.")
                output = io.StringIO()
                writer = csv.writer(output)
                width = 0
                for index, record in enumerate(records):
                    values = {}
                    for cell in record.findall(f"{SHEET}c"):
                        address = re.fullmatch(r"([A-Z]{1,3})[0-9]+", cell.get("r", ""))
                        if not address:
                            raise ValueError("Workbook contains an unsupported cell address.")
                        column = 0
                        for letter in address[1]:
                            column = column * 26 + ord(letter) - 64
                        if column > 256:
                            raise ValueError("Excel imports support up to 256 columns per worksheet.")
                        value = cell.findtext(f"{SHEET}v", "")
                        if cell.get("t") == "s":
                            string_index = int(value)
                            if not 0 <= string_index < len(strings):
                                raise ValueError("The workbook has an invalid shared text reference.")
                            value = strings[string_index]
                        elif cell.get("t") == "inlineStr":
                            value = "".join(node.text or "" for node in cell.iter(f"{SHEET}t"))
                        values[column] = value
                    if index == 0:
                        width = max(values, default=0)
                    if not width or any(column > width and value for column,value in values.items()):
                        raise ValueError("Place a header in the first row for every data column.")
                    data_row = [values.get(column,"") for column in range(1,width+1)]
                    if index == 0 or any(data_row):
                        writer.writerow(data_row)
                    if output.tell() > remaining:
                        raise ValueError("Expanded Excel data exceeds the 12 MB upload limit.")
                data = output.getvalue().encode("utf-8")
                remaining -= len(data)
                if remaining < 0:
                    raise ValueError("Expanded Excel data exceeds the 12 MB upload limit.")
                files.append((sheet.attrib["name"] + ".csv",data))
            return files
    except (BadZipFile, KeyError, ET.ParseError, IndexError, RuntimeError) as error:
        raise ValueError("Could not read this Excel workbook.") from error
