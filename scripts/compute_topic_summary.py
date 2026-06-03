#!/usr/bin/env python3

import csv
import re
from collections import OrderedDict
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parent.parent


def load_rows():
    rows = []
    for path in sorted(REPO_ROOT.glob("output/*analysis.csv")):
        with open(path, newline="", encoding="utf-8") as fh:
            reader = csv.DictReader(fh)
            for row in reader:
                if row["Replication Package (Y/N)"] not in {"Y", "N"}:
                    continue
                if row["Replicable from Description (Y/N)"] not in {"Y", "N"}:
                    continue
                rows.append(row)
    return rows


TOPIC_RULES = OrderedDict([
    (
        "Accessibility, Health, and Therapy",
        [
            r"\baccessib",
            r"\bblind\b",
            r"low vision",
            r"visual impair",
            r"bionic vision",
            r"\bdeaf\b",
            r"hard of hearing",
            r"\bstroke\b",
            r"\btherapy\b",
            r"\brehab",
            r"\bdental\b",
            r"\bhealth\b",
            r"\bmedical\b",
            r"\bhygiene\b",
        ],
    ),
    (
        "Training, Education, and Simulation",
        [
            r"\btraining\b",
            r"\beducation",
            r"\blecture",
            r"\blearning\b",
            r"\bteacher\b",
            r"\bclassroom\b",
            r"\bskill retention\b",
            r"\bnovice programmer",
        ],
    ),
    (
        "Displays, Optics, and Rendering Hardware",
        [
            r"near-eye",
            r"\beyebox\b",
            r"\bholograph",
            r"projector-camera",
            r"\bpinlight\b",
            r"\boptics?\b",
            r"\bdisplay\b",
            r"\bdisplays\b",
            r"\brendering\b",
            r"\bfoveated\b",
            r"\bstereo rendering\b",
            r"\bpath tracing\b",
            r"gaussian rendering",
            r"\bgaussian splatting\b",
        ],
    ),
    (
        "Tracking, Localization, and Mapping",
        [
            r"\blocalization\b",
            r"\btracking\b",
            r"\btracked\b",
            r"\bpose estimation\b",
            r"\bpose tracking\b",
            r"\bgaze tracking\b",
            r"\bhand tracking\b",
            r"\bslam\b",
            r"\bodometry\b",
            r"\bregistration\b",
            r"\bcalibration\b",
            r"\bspatial map",
            r"\bmini-map\b",
            r"\bmapping\b(?! study)",
        ],
    ),
    (
        "Machine Learning, AI, and Computer Vision",
        [
            r"\bllm\b",
            r"language model",
            r"\bneural\b",
            r"\bdeep learning\b",
            r"computer vision",
            r"\brecognition\b",
            r"\bclassification\b",
            r"\bsegmentation\b",
            r"\bdiffusion\b",
            r"\bai-driven\b",
            r"\bevent-frame\b",
        ],
    ),
    (
        "Avatars, Embodiment, and Telepresence",
        [
            r"\bavatar",
            r"\bembod",
            r"\btelepresence\b",
            r"\bteleoperation\b",
            r"\bvirtual agent\b",
            r"\bvirtual agents\b",
            r"\bconversational agent\b",
            r"\bconversational agents\b",
            r"\bcopresence\b",
            r"\bco-presence\b",
            r"\bsocial vr\b",
            r"\bfacial mimicry\b",
        ],
    ),
    (
        "Visualization, Data, and Analytics",
        [
            r"\bvisualization\b",
            r"\bvisual analytics\b",
            r"\bscatterplot",
            r"\bknowledge space",
            r"\banalytics\b",
            r"\bnotebook\b",
            r"\bdata\b",
        ],
    ),
    (
        "Perception, Cognition, and User Studies",
        [
            r"\bperception\b",
            r"\bcognition\b",
            r"\bbias\b",
            r"\bmemory\b",
            r"\bcybersickness\b",
            r"\bempathy\b",
            r"\bprivacy\b",
            r"\bpresence\b",
            r"\bagency\b",
            r"\bresponsibility\b",
            r"\bthreat\b",
            r"\bproteus\b",
            r"\billusion\b",
            r"\bproxemic",
            r"\bworking memory\b",
            r"\bidentification\b",
        ],
    ),
    (
        "Interaction, Input, and Interfaces",
        [
            r"\binteraction\b",
            r"\binterface\b",
            r"\binterfaces\b",
            r"\bgesture\b",
            r"\bhaptic",
            r"\bcontroller\b",
            r"\bpointing\b",
            r"\bsteering\b",
            r"\bselection\b",
            r"\bgrasp",
            r"\bnavigation\b",
            r"\bteleport",
            r"\blocomo",
            r"\binput\b",
            r"\baiming\b",
            r"\bdrawing\b",
            r"\bnotification\b",
            r"\btouch interaction\b",
            r"\bauthoring tool\b",
        ],
    ),
])


def classify_topic(text):
    normalized = text.lower()
    for category, patterns in TOPIC_RULES.items():
        for pattern in patterns:
            if re.search(pattern, normalized):
                return category
    return "Other or General XR"


def summarize(rows):
    order = list(TOPIC_RULES.keys()) + ["Other or General XR"]
    summary = OrderedDict(
        (
            category,
            {"papers": 0, "package_y": 0, "replicable_y": 0},
        )
        for category in order
    )

    for row in rows:
        text = f"{row['Paper Name']} {row['Paper Topic']}"
        category = classify_topic(text)
        summary[category]["papers"] += 1
        summary[category]["package_y"] += row["Replication Package (Y/N)"] == "Y"
        summary[category]["replicable_y"] += row["Replicable from Description (Y/N)"] == "Y"

    return summary


def format_percent(numerator, denominator):
    if not denominator:
        return "0.00"
    return f"{(numerator / denominator) * 100:.2f}"


def main():
    rows = load_rows()
    summary = summarize(rows)
    print("Topic Group|Papers|Package Y|Package %|Replicable Y|Replicable %")
    for category, counts in summary.items():
        papers = counts["papers"]
        package_y = counts["package_y"]
        replicable_y = counts["replicable_y"]
        print(
            f"{category}|{papers}|{package_y}|{format_percent(package_y, papers)}|"
            f"{replicable_y}|{format_percent(replicable_y, papers)}"
        )


if __name__ == "__main__":
    main()
