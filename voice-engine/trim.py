"""Run in a fresh interpreter: Windows locks imported DLLs."""
import shutil
import sysconfig
from pathlib import Path

root = Path.cwd() / 'python'
site = Path(sysconfig.get_path('purelib'))
stdlib = Path(sysconfig.get_path('stdlib'))
assert site.is_relative_to(root) and stdlib.is_relative_to(root)


def remove(path):
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


for name in ('include', 'libs', 'share', 'Scripts', 'tcl', 'Tools', 'lib/pkgconfig'):
    remove(root / name)
for name in ('ensurepip', 'idlelib', 'tkinter', 'turtledemo', 'venv'):
    remove(stdlib / name)
for pattern in ('scipy*', 'pip', 'pip-*.dist-info', 'pocket_tts/config', 'pocket_tts/main.py',
                'pocket_tts/__main__.py', 'torch/include', 'torch/share',
                'torch/lib/*.lib', 'functorch/examples'):
    for path in site.glob(pattern):
        remove(path)
for path in (root / 'bin').glob('*'):
    if path.name != 'python3.12':
        remove(path)
for path in root.rglob('*'):
    if path.name in {'test', 'tests', '__pycache__', 'benchmarks'} or path.suffix in {'.pyc', '.pyo', '.a', '.pdb'}:
        remove(path)
