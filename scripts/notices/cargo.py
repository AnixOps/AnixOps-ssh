#!/usr/bin/env python3
"""Generate notices offline after cargo fetch --locked. Requires Python 3.11+."""

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import sys
import tarfile
import tempfile
import textwrap
import tomllib
from collections import defaultdict
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
CACHE = Path(os.environ.get("CARGO_HOME") or Path.home() / ".cargo") / "registry/cache"
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"

# Include nested and vendored license documents, including ring's once_cell,
# HIDAPI, SQLCipher, D-Bus, Wayland, and packages with several license choices.
DOCUMENT = re.compile(
    r"(?:^|[_.-])(?:licen[cs]es?|unlicense|copying|copyrights?|notices?|authors|"
    r"contributors|third[_.-]?party(?:[_.-]?notices?)?|attribution|acknowledgements?|"
    r"patents|credits)(?:$|[_.-])", re.I
)
SOURCE = {
    ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".m", ".mm", ".s", ".asm",
    ".pl", ".swift", ".kt", ".java", ".js", ".ts", ".py", ".xml", ".md",
    ".cmake", ".sh", ".toml",
}
CREDIT = re.compile(
    r"^[ \t/*#;!@%-]*(?:SPDX-FileCopyrightText:[ \t]*)?"
    r"((?:Copyright[ \t:]+(?:\(c\)|©|[0-9]|[A-Z][a-z])|©[ \t]*[0-9])[^\n\r]{0,300})$",
    re.M,
)
GRANT = re.compile(
    r"^[ \t/*#;!@%-]*(Permission is hereby granted, free|Permission to use, copy, modify|"
    r"Redistribution and use in source and binary forms)",
    re.M,
)


def clean(text):
    return "\n".join(line.rstrip() for line in text.splitlines()).strip("\n")


def key(text):
    return " ".join(text.split())


def cached(package):
    """Read the locked archive without trusting a mutable source directory."""
    filename = f"{package['name']}-{package['version']}.crate"
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_+.-]*", filename):
        raise ValueError(f"Unexpected package filename {filename}")
    for path in sorted(CACHE.glob(f"*/{filename}")):
        with path.open("rb") as stream:
            data = stream.read(64 * 1024 * 1024 + 1)
        if len(data) > 64 * 1024 * 1024:
            raise ValueError(f"Review oversized archive {filename}")
        if hashlib.sha256(data).hexdigest() == package["checksum"]:
            return filename, data
    raise ValueError(f"Missing or corrupt cache entry for {filename}. Run cargo fetch --locked.")


def read_archive(filename, data):
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for item in archive:
            if not item.isfile():
                continue
            name = PurePosixPath(item.name).relative_to(filename.removesuffix(".crate"))
            suffix = name.suffix.lower()
            document = (
                DOCUMENT.search(name.name)
                and not name.name.startswith(".")
                and (suffix not in SOURCE or suffix == ".md" or str(name) == ".cargo/license.rs")
            ) or name.parent.name.lower() == "licenses"
            meta = str(name) in {"Cargo.toml", ".cargo_vcs_info.json"}
            if not document and not meta and suffix not in SOURCE:
                continue
            limit = (1 if document or meta else 16) * 1024 * 1024
            if item.size > limit:
                raise ValueError(f"{filename}/{name} needs review (oversized file)")
            raw = archive.extractfile(item).read(item.size)
            if document or meta:
                yield str(name), raw.decode("utf-8-sig"), document
            elif b"opyright" in raw or b"OPYRIGHT" in raw or b"\xc2\xa9" in raw:
                yield str(name), raw.decode("utf-8-sig", "surrogateescape"), False


def attributions(text):
    """Keep wrapped author lists and cross-references in Rust file headers."""
    for match in CREDIT.finditer(text.replace("\r", "")):
        credit = match[1].rstrip(" */")
        for line in match.string[match.end() + 1:match.end() + 1024].splitlines():
            if not line.startswith("// ") or not credit.endswith(
                (",", " and", " and at", "See the", "See the COPYRIGHT")
            ):
                break
            credit += "\n" + line[3:].strip()
        yield credit


def inline(text):
    """Retain embedded grants which have no corresponding standalone file."""
    for match in GRANT.finditer(text):
        prefix = text[match.start():match.start(1)].strip()
        block = text[match.start(1):match.start(1) + 16384]
        if prefix.startswith("//"):
            lines = block.splitlines()
            end = next((n for n, line in enumerate(lines[1:], 1)
                        if not re.match(r"^\s*//(?![!/])", line) and line.strip()), len(lines))
            block = re.sub(r"(?m)^[ \t]*// ?", "", "\n".join(lines[:end]))
        elif "*" in prefix or (
            text.rfind("/*", 0, match.start()) > text.rfind("*/", 0, match.start())
        ):
            block = block.partition("*/")[0]
            block = re.sub(r"(?m)^[ \t]*\*+ *(?:// *)?", "", block)
        elif prefix:
            continue
        else:
            # Markdown license excerpts in READMEs.
            block = block.partition("```")[0]
        # Several source files follow a standard ISC grant with unrelated
        # code documentation in the same comment block.
        ending = re.search(r"PERFORMANCE OF\s+THIS SOFTWARE\.", block)
        if ending:
            block = block[:ending.end()]
        yield clean(re.split(r"(?m)^={6,}|^\*{6,}", block)[0])


def project(package, filename, data, supplements):
    label = f"{package['name']}@{package['version']}"
    docs, grants = {}, {}
    credits = set()
    vcs, manifest = {}, {}
    for name, text, document in read_archive(filename, data):
        if name == "Cargo.toml":
            manifest = tomllib.loads(text)["package"]
        elif name == ".cargo_vcs_info.json":
            vcs = json.loads(text)
        elif document:
            docs[name] = clean(text)
        elif name == "sqlite3/sqlite3.h":
            # SQLite ships its public-domain dedication in the amalgamation.
            header = text.partition("**********")[0]
            docs[name] = clean(re.sub(r"(?m)^(?:/\*|\*\* ?)", "", header))
        elif name.endswith(".xml"):
            for i, block in enumerate(re.findall(r"<copyright>(.*?)</copyright>", text, re.S), 1):
                docs[f"{name}#{i}"] = clean(textwrap.dedent(block))
        else:
            credits.update(attributions(text))
            for grant in inline(text):
                grants.setdefault(key(grant), (name, grant))

    if (manifest["name"], manifest["version"]) != (package["name"], package["version"]):
        raise ValueError(f"{label} has mismatched package metadata")
    if "license-file" in manifest and manifest["license-file"] not in docs:
        raise ValueError(f"{label} needs review of {manifest['license-file']}")
    license_id = manifest.get("license") or manifest.get("license-file")
    if not license_id:
        raise ValueError(f"{label} lacks a license declaration")

    for entry in supplements.pop(label, []):
        if "origin" in entry:
            docs[entry["origin"]] = clean(entry["text"])
            continue
        revision = vcs.get("git", {}).get("sha1")
        sources = [
            url for url in entry["sources"]
            if f"/blob/{revision}/" in url or url.startswith("https://api.nuget.org/")
        ]
        if len(sources) != 1:
            raise ValueError(f"{label} needs a new upstream license review")
        docs[sources[0]] = clean(entry["text"])

    # Use the manifest declaration for missing or abbreviated standard texts.
    # Never invent a copyright holder from an author field.
    bundled = key(" ".join(docs.values())).lower()
    if "Apache-2.0" in license_id and "grant of copyright license" not in bundled:
        docs["Apache-2.0 (Cargo.toml)"] = None
    if license_id == "MPL-2.0" and "1. definitions" not in bundled:
        docs["MPL-2.0 (Cargo.toml)"] = None
    if manifest.get("repository") == "https://github.com/madsmtm/objc2":
        docs["MIT (Cargo.toml)"] = None
    if not docs or (
        license_id == "MIT"
        and "permission is hereby granted" not in bundled
        and "MIT (Cargo.toml)" not in docs
    ):
        raise ValueError(f"{label} needs a version-specific license supplement")
    has_root = any("/" not in name and DOCUMENT.search(name) for name in docs)
    if not has_root and manifest.get("authors"):
        docs["Cargo.toml authors"] = "\n".join(manifest["authors"])

    extras = sorted(c for c in credits if c and key(c).lower() not in bundled)
    if extras:
        docs["Source attributions"] = "\n".join(extras)
    for normalized, (name, grant) in grants.items():
        if normalized.lower() not in bundled:
            docs[name] = clean(docs.get(name, "") + "\n\n" + grant)
    return license_id, docs


def sections(text):
    # Keep exact words, including customized appendices. Share repeated grants
    # across copyright notices and repeated Apache terms across appendices.
    for part in re.split(
        r"(?m)(?=^[ \t]*TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION)|"
        r"(?<=additional liability\.)\s*\n|"
        r"(?=^Permission is hereby granted, free of charge, to any)",
        text,
    ):
        if part.strip():
            yield clean(part)


def generate(lock_bytes, mpl):
    lock = tomllib.loads(lock_bytes.decode("utf-8"))
    extra = tomllib.loads((HERE / "cargo-supplements.toml").read_text(encoding="utf-8"))
    supplements = defaultdict(list)
    for entry in extra["document"]:
        for label in entry["packages"]:
            supplements[label].append(entry)

    projects = {}
    for package in lock["package"]:
        if "source" not in package:
            continue
        if package["source"] != REGISTRY:
            raise ValueError(f"Review new package source {package['source']}")
        label = f"{package['name']}@{package['version']}"
        filename, data = cached(package)
        projects[label] = project(package, filename, data, supplements)
        if "MPL-2.0" in projects[label][0]:
            mpl[filename] = (package["name"], data)
    if supplements:
        raise ValueError(f"Review obsolete cargo-supplements.toml entries {sorted(supplements)}")

    shared = {
        "Apache-2.0 (Cargo.toml)": next(
            d["LICENSE-APACHE"] for p, (_, d) in projects.items() if p.startswith("anstream@")
        ),
        "MPL-2.0 (Cargo.toml)": next(
            d["LICENSE"] for p, (_, d) in projects.items() if p.startswith("cssparser@")
        ),
        "MIT (Cargo.toml)": next(
            e["text"] for e in extra["document"] if any(p.startswith("ndk@") for p in e["packages"])
        ),
    }
    numbers, texts, index = {}, [], []
    for label, (license_id, docs) in projects.items():
        refs = []
        for name, text in sorted(docs.items()):
            if text is None:
                text = shared[name]
            if not text.strip() or "\0" in text:
                raise ValueError(f"Review empty or binary notice {label}/{name}")
            parts = []
            for section in sections(text):
                normalized = key(section)
                if normalized not in numbers:
                    texts.append(section)
                    numbers[normalized] = len(texts)
                parts.append(f"[{numbers[normalized]:03}]")
            refs.append(name + " " + " ".join(parts))
        row = f"{label} | {license_id} | " + refs[0]
        for ref in refs[1:]:
            separator = ", " if len(row.rsplit("\n", 1)[-1]) + len(ref) < 118 else ",\n    "
            row += separator + ref
        index.append(row)

    mpl_links = "\n".join(
        f"https://static.crates.io/crates/{name}/{filename}"
        for filename, (name, _) in sorted(mpl.items())
    )
    yield f"""AnixOps SSH — Rust dependencies

Generated from Cargo.lock by scripts/notices/cargo.py.
Includes {len(projects)} external package versions across all platforms, including
build and test dependencies. Individual products may use a subset.

The index gives the license expression from Cargo.toml. Alternative licenses
and notices for embedded software are reproduced as supplied. An entry can
reference several numbered sections in order. Identical wording is shared
across files, ignoring whitespace and line wrapping. Source attributions
are collected from source comments. Pinned URLs identify upstream additions.
Where a standard text is missing or abbreviated, the Cargo.toml references
use Apache-2.0 from anstream, MPL-2.0 from cssparser or MIT from ndk.

The published source archive for each component, including MPL-2.0 packages
and bundled software, is available by substituting its name and version in
https://static.crates.io/crates/<name>/<name>-<version>.crate

Source code for packages under the Mozilla Public License 2.0 is available
with the corresponding AnixOps SSH release in MPL-sources.tar.gz, or directly
from the following archives.

{mpl_links}

Component index
"""
    yield "\n".join(index)
    yield "\nLicense texts and notices\n"
    for i, text in enumerate(texts, 1):
        yield f"----- [{i:03}] -----\n\n{text}\n"


def write_sources(path, lock_bytes, mpl):
    """Publish a deterministic flat tarball of the original, verified crates."""
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    pending = Path(tmp.name)
    try:
        with tmp, gzip.GzipFile(
            filename="", mode="wb", fileobj=tmp, mtime=0
        ) as compressed, tarfile.open(fileobj=compressed, mode="w") as tar:
            files = {"Cargo.lock": lock_bytes, **{f: data for f, (_, data) in mpl.items()}}
            for name, data in sorted(files.items()):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mpl-sources", metavar="PATH", type=Path,
                        help="also write Cargo.lock and the unmodified MPL crates as a tar.gz")
    args = parser.parse_args()
    lock = (HERE.parents[1] / "Cargo.lock").read_bytes()
    mpl = {}
    output = ("\n".join(generate(lock, mpl)).rstrip() + "\n").encode("utf-8")
    if args.mpl_sources:
        write_sources(args.mpl_sources, lock, mpl)
    sys.stdout.buffer.write(output)


if __name__ == "__main__":
    main()
