import io
import os
import posixpath
import re
import subprocess
import tempfile
import zipfile
import zlib
from email.parser import BytesParser
from email.policy import default as email_policy
from xml.etree import ElementTree as ET


def parse_multipart(content_type, body):
    if not content_type or "multipart/form-data" not in content_type.lower():
        return [{"filename": "upload.bin", "data": body}]
    raw = (
        b"Content-Type: "
        + content_type.encode("latin-1", "ignore")
        + b"\r\nMIME-Version: 1.0\r\n\r\n"
        + body
    )
    msg = BytesParser(policy=email_policy).parsebytes(raw)
    parts = []
    for part in msg.iter_parts():
        fn = part.get_filename() or ""
        payload = part.get_payload(decode=True) or b""
        parts.append({"filename": fn, "data": payload})
    return parts


def clean_extracted_document_text(text):
    t = str(text or "")
    t = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", " ", t)
    t = re.sub(r'\bHYPERLINK\s+"[^"]*"(?:\s+\\[a-z]\s+"[^"]*")?\s*', "", t, flags=re.IGNORECASE)
    t = re.sub(r"\b(?:PAGEREF|TOC|SEQ|REF|STYLEREF|EMBED|INCLUDEPICTURE|SHAPE)\s+[^\n\r]{1,80}", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\b(?:HYPERLINK|MERGEFORMAT|FORMTEXT|themeManager\S*|schemas\.openxmlformats\S*|SelectedStyle|ds:datastoreItem\S*)\b", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"^\s*PAGE(?:\s+\d+)?\s*$", "", t, flags=re.IGNORECASE | re.MULTILINE)
    t = re.sub(r"[ \t]{2,}", " ", t)
    return re.sub(r"\n{3,}", "\n\n", t).strip()


def extract_text_from_doc_bytes(data_bytes):
    chunks = []
    try:
        u16 = data_bytes.decode("utf-16-le", errors="ignore")
        for m in re.finditer(r"[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһA-Za-z0-9][А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһA-Za-z0-9\s.,:;!?()«»\"'–—-]{18,}", u16):
            s = m.group(0).strip()
            if re.search(r"[А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһ]{3,}", s) and not re.search(r"(?:Root Entry|WordDocument|SummaryInformation|Microsoft Word|Times New Roman|Calibri|Cambria|Normal\.dotm)", s, re.IGNORECASE):
                chunks.append(s)
    except Exception:
        pass
    if sum(len(c) for c in chunks) < 120:
        try:
            cp = data_bytes.decode("cp1251", errors="ignore")
            for m in re.finditer(r"[А-Яа-яЁё][А-Яа-яЁёA-Za-z0-9\s.,:;!?()«»\"'–—-]{22,}", cp):
                s = m.group(0).strip()
                if len(re.findall(r"[А-Яа-яЁё]", s)) >= 12:
                    chunks.append(s)
        except Exception:
            pass
    dedup, seen = [], set()
    for ch in chunks:
        norm = re.sub(r"\s+", " ", ch).strip()
        key = norm[:60].lower()
        if len(norm) > 20 and key not in seen:
            seen.add(key)
            dedup.append(norm)
    return clean_extracted_document_text("\n".join(dedup))[:24000]


def extract_text_from_docx_bytes(data_bytes):
    texts = []
    with zipfile.ZipFile(io.BytesIO(data_bytes)) as zf:
        if "word/document.xml" in zf.namelist():
            root = ET.fromstring(zf.read("word/document.xml"))
            for p in root.iter():
                if not p.tag.endswith("}p"):
                    continue
                p_parts = []
                for elem in p.iter():
                    if elem.tag.endswith("}t") and elem.text:
                        p_parts.append(elem.text)
                    elif elem.tag.endswith("}tab"):
                        p_parts.append("\t")
                    elif elem.tag.endswith("}br"):
                        p_parts.append("\n")
                line = "".join(p_parts).strip()
                if line:
                    texts.append(line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(texts)).strip()


def natural_slide_key(path_str):
    m = re.search(r"(\d+)\.xml$", path_str)
    return int(m.group(1)) if m else 9999


def extract_text_from_pptx_bytes(data_bytes):
    slides_text = []
    with zipfile.ZipFile(io.BytesIO(data_bytes)) as zf:
        names = set(zf.namelist())
        slide_files = sorted(
            [f for f in names if f.startswith("ppt/slides/slide") and f.endswith(".xml")],
            key=natural_slide_key,
        )
        for idx, sfile in enumerate(slide_files, 1):
            root = ET.fromstring(zf.read(sfile))
            para_lines = []
            for p in root.iter():
                if not p.tag.endswith("}p"):
                    continue
                runs = [e.text for e in p.iter() if e.tag.endswith("}t") and e.text]
                line = "".join(runs).strip()
                if line:
                    para_lines.append(line)

            note_file = f"ppt/notesSlides/notesSlide{idx}.xml"
            slide_name = os.path.basename(sfile)
            rels_path = f"ppt/slides/_rels/{slide_name}.rels"
            if rels_path in names:
                try:
                    rroot = ET.fromstring(zf.read(rels_path))
                    for rel in rroot:
                        if "notesSlide" in rel.attrib.get("Type", ""):
                            resolved = posixpath.normpath(posixpath.join("ppt/slides", rel.attrib.get("Target", "")))
                            if resolved in names:
                                note_file = resolved
                            break
                except Exception:
                    pass
            if note_file in names:
                try:
                    nroot = ET.fromstring(zf.read(note_file))
                    nlines = []
                    for np in nroot.iter():
                        if not np.tag.endswith("}p"):
                            continue
                        nline = "".join(e.text for e in np.iter() if e.tag.endswith("}t") and e.text).strip()
                        if nline:
                            nlines.append(nline)
                    if nlines:
                        para_lines.append("Заметки: " + " ".join(nlines))
                except Exception:
                    pass
            if para_lines:
                slides_text.append("\n".join(para_lines))
    return "\n\n".join(slides_text).strip()


def extract_text_from_rtf_bytes(data_bytes):
    raw = data_bytes.decode("latin-1", errors="ignore")
    txt = re.sub(r"\\'[0-9a-fA-F]{2}", lambda m: bytes.fromhex(m.group(1)).decode("cp1251", errors="ignore"), raw)
    txt = re.sub(r"\\u(-?\d+)\??", lambda m: chr(int(m.group(1)) + (65536 if int(m.group(1)) < 0 else 0)), txt)
    txt = re.sub(r"\\(?:par|line)\b", "\n", txt)
    txt = re.sub(r"\\[a-zA-Z]+-?\d*\s?", " ", txt)
    txt = txt.replace("{", " ").replace("}", " ")
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in txt.splitlines()]
    return "\n".join(ln for ln in lines if len(ln) > 1).strip()


def _decode_pdf_hex_token(hex_bytes, bfchar_map):
    h = re.sub(rb"\s+", b"", hex_bytes).upper()
    if not h:
        return ""
    if bfchar_map:
        out = []
        step = 4 if len(h) % 4 == 0 else 2
        for i in range(0, len(h), step):
            code = h[i : i + step].decode("ascii", errors="ignore")
            if code in bfchar_map:
                out.append(bfchar_map[code])
            elif step == 4:
                try:
                    out.append(bytes.fromhex(code).decode("utf-16-be", errors="ignore"))
                except Exception:
                    pass
        if out:
            return "".join(out)
    try:
        raw_b = bytes.fromhex(h.decode("ascii", errors="ignore"))
        if raw_b.startswith(b"\xfe\xff") or (len(raw_b) >= 4 and len(raw_b) % 2 == 0 and raw_b[0] in (0x00, 0x04)):
            return raw_b.decode("utf-16-be", errors="ignore")
        return raw_b.decode("cp1251", errors="ignore")
    except Exception:
        return ""


def _decode_pdf_literal_token(lit_bytes):
    b = re.sub(rb"\\([0-7]{1,3})", lambda m: bytes([int(m.group(1), 8)]), lit_bytes)
    b = (
        b.replace(rb"\n", b"\n").replace(rb"\r", b" ").replace(rb"\t", b" ")
        .replace(rb"\(", b"(").replace(rb"\)", b")").replace(rb"\\", b"\\")
    )
    if b.startswith(b"\xfe\xff"):
        return b[2:].decode("utf-16-be", errors="ignore")
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("cp1251", errors="ignore")


def extract_text_from_pdf_bytes(data_bytes):
    for mod_name in ("pypdf", "PyPDF2"):
        try:
            pdf_mod = __import__(mod_name)
            reader = pdf_mod.PdfReader(io.BytesIO(data_bytes))
            pages_txt = []
            for page in reader.pages[:45]:
                pt = (page.extract_text() or "").strip()
                if pt:
                    pages_txt.append(pt)
            joined_lib = "\n\n".join(pages_txt).strip()
            if len(joined_lib) > 40:
                return joined_lib[:30000]
        except Exception:
            pass

    streams = []
    for m in re.finditer(rb"(?<!end)stream[ \t]*\r?\n(.*?)\r?\n?endstream", data_bytes, re.DOTALL):
        raw_stream = m.group(1)
        decompressed = None
        for wbits in (zlib.MAX_WBITS, -zlib.MAX_WBITS, zlib.MAX_WBITS | 32):
            try:
                decompressed = zlib.decompress(raw_stream, wbits)
                break
            except Exception:
                pass
        streams.append(decompressed if decompressed else raw_stream)

    bfchar_map = {}
    for st in streams:
        if b"beginbfchar" in st:
            for block in re.finditer(rb"beginbfchar(.*?)endbfchar", st, re.DOTALL):
                for cm in re.finditer(rb"<([0-9A-Fa-f]{2,4})>[ \t]*<([0-9A-Fa-f]{4,8})>", block.group(1)):
                    try:
                        bfchar_map[cm.group(1).decode("ascii").upper()] = bytes.fromhex(cm.group(2).decode("ascii")).decode("utf-16-be", errors="ignore")
                    except Exception:
                        pass
        if b"beginbfrange" in st:
            for block in re.finditer(rb"beginbfrange(.*?)endbfrange", st, re.DOTALL):
                for rm in re.finditer(rb"<([0-9A-Fa-f]{2,4})>[ \t]*<([0-9A-Fa-f]{2,4})>[ \t]*<([0-9A-Fa-f]{4})>", block.group(1)):
                    try:
                        sc, ec, tu = int(rm.group(1), 16), int(rm.group(2), 16), int(rm.group(3), 16)
                        w = len(rm.group(1))
                        for off in range(min(256, max(0, ec - sc + 1))):
                            bfchar_map[f"{sc + off:0{w}X}"] = chr(tu + off)
                    except Exception:
                        pass

    chunks = []
    token_re = re.compile(rb"\(((?:\\.|[^()\\]){1,400})\)\s*Tj|<([0-9A-Fa-f\s]{2,800})>\s*Tj|\[(.*?)\]\s*TJ", re.DOTALL)
    inner_re = re.compile(rb"\(((?:\\.|[^()\\])+)\)|<([0-9A-Fa-f\s]+)>")
    for target in streams:
        if b"beginbfchar" in target and b"BT" not in target:
            continue
        for tm in token_re.finditer(target):
            if tm.group(1) is not None:
                txt = _decode_pdf_literal_token(tm.group(1))
            elif tm.group(2) is not None:
                txt = _decode_pdf_hex_token(tm.group(2), bfchar_map)
            else:
                parts_txt = []
                for im in inner_re.finditer(tm.group(3) or b""):
                    if im.group(1) is not None:
                        parts_txt.append(_decode_pdf_literal_token(im.group(1)))
                    elif im.group(2) is not None:
                        parts_txt.append(_decode_pdf_hex_token(im.group(2), bfchar_map))
                txt = "".join(parts_txt)
            clean = re.sub(r"[^А-Яа-яЁёӘәІіҢңҒғҮүҰұҚқӨөҺһA-Za-z0-9.,:;!?()/%+=«»\"'–—\s-]+", " ", txt)
            clean = re.sub(r"\s+", " ", clean).strip()
            if len(clean) >= 2:
                chunks.append(clean)
    joined = " ".join(chunks).strip()
    return joined[:24000] if len(joined) > 45 else ""


def extract_uploaded_part(filename, data):
    ext = os.path.splitext(filename.lower())[1]
    text = ""
    warning = None
    if ext == ".pptx":
        text = extract_text_from_pptx_bytes(data)
    elif ext == ".docx":
        text = extract_text_from_docx_bytes(data)
    elif ext == ".doc":
        try:
            with tempfile.NamedTemporaryFile(suffix=".doc", delete=False) as tf:
                tf.write(data)
                tmp_path = tf.name
            try:
                res = subprocess.run(["textutil", "-convert", "txt", "-stdout", tmp_path], capture_output=True, text=True, timeout=10)
                if res.returncode == 0 and res.stdout.strip():
                    text = res.stdout.strip()
            finally:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
        except Exception:
            pass
        if len(text) < 40:
            text = extract_text_from_doc_bytes(data)
    elif ext == ".rtf":
        text = extract_text_from_rtf_bytes(data)
    elif ext == ".pdf":
        text = extract_text_from_pdf_bytes(data)
        if not text:
            warning = f"Файл {filename} похож на скан (картинку) без текстового слоя."
    elif ext in (".txt", ".md", ".csv", ".json"):
        text = data.decode("utf-8", errors="ignore").strip()
    else:
        warning = f"Формат {ext or 'неизвестен'} не поддерживает прямое извлечение текста."
    return clean_extracted_document_text(text), warning
