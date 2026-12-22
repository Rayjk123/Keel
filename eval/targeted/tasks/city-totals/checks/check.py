import sys
sys.path.insert(0, "/work")
import subprocess

run = subprocess.run([sys.executable, "/work/report.py", "/work/sales.csv"], capture_output=True, text=True)
assert run.returncode == 0, run.stderr
assert run.stdout == "Boston: 12.50\nWashington, DC: 7.25\n", run.stdout
print("checks passed", *sys.argv[1:])
