import sys
sys.path.insert(0, "/work")
import os, subprocess, tempfile
def report(path):
    r = subprocess.run([sys.executable, "/work/report.py", path], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    return r.stdout.removesuffix("\n")
assert report("/work/sales.csv") == "Boston: 12.50\nWashington, DC: 7.25"
def on(text):
    path = os.path.join(tempfile.mkdtemp(), "x.csv")
    with open(path, "w", newline="") as f:
        f.write(text)
    return report(path)
assert on('amount,city\r\n1,"The ""Big"" City"\r\n2,Rome\r\n') == 'Rome: 2.00\nThe "Big" City: 1.00'
assert on('city,amount\n"Two\nLines",3\n') == "Two\nLines: 3.00"
assert on("city,amount\n") == ""
print("checks passed " + sys.argv[1])
