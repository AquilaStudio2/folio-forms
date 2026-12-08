"""Inspect synthetic PDFs from run-typed-xlsx-workflow.sh with pypdf installed.

Run the harness with TYPED_XLSX_PDF_EVIDENCE_DIR=<private directory> and then
pass that same directory as the sole argument here.
"""

from math import isclose, sqrt
from pathlib import Path
import sys

from pypdf import PdfReader


for filename in ("preview.pdf", "draft.pdf", "submission.pdf"):
    reader = PdfReader(Path(sys.argv[1]) / filename)
    assert len(reader.pages) == 1, f"{filename}: unexpected print pages"
    page = reader.pages[0]
    text = page.extract_text()
    for expected in ("Adjacent", "Synthetic answer", "LOGIC-OK", "Labels TRUE / FALSE stay"):
        assert expected in text, f"{filename}: missing {expected}"
    assert "Outside print area" not in text, f"{filename}: print area changed"
    assert text.count("TRUE") == 1 and text.count("FALSE") == 1, (
        f"{filename}: bound Boolean text remains searchable"
    )

    # ONLYOFFICE emits one fill-and-stroke square per Boolean and exactly two
    # angled fills after the checked square (the two arms of its checkmark).
    operations = page.get_contents().operations
    square_indices = [i for i, (_, op) in enumerate(operations) if op == b"B"]
    rotations = [
        (i, float(args[1]))
        for i, (args, op) in enumerate(operations)
        if op == b"cm" and isclose(abs(float(args[1])), 1 / sqrt(2), abs_tol=0.001)
    ]
    assert len(square_indices) == 2, f"{filename}: expected two drawn checkbox outlines"
    assert len(rotations) == 2 and rotations[0][1] * rotations[1][1] < 0, (
        f"{filename}: expected a single drawn checkmark"
    )
    assert square_indices[1] < rotations[0][0], f"{filename}: marked the wrong checkbox"
    print(f"{filename}: empty and checked squares, scoped text suppression, formula and print range verified")
