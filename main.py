"""Entrypoint required by the bounty brief: copy PREDICTED.json to /output."""
import os
import shutil
import sys


def main() -> int:
    src = os.path.join(os.path.dirname(os.path.abspath(__file__)), "PREDICTED.json")
    if not os.path.exists(src):
        print("PREDICTED.json missing (bind step not done yet)", file=sys.stderr)
        return 1
    os.makedirs("/output", exist_ok=True)
    shutil.copyfile(src, "/output/PREDICTED.json")
    print("copied PREDICTED.json to /output/PREDICTED.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
