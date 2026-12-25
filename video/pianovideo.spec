# PyInstaller recipe for the video helper bundled with the ezpiano desktop app.
#   py -m PyInstaller video/pianovideo.spec --noconfirm --distpath build/video --workpath build/pyinstaller
# Output: build/video/pianovideo/pianovideo.exe (+ its libraries), copied into the installer by electron-builder.
from pathlib import Path

here = Path(SPECPATH)

a = Analysis(
    [str(here / "pianovideo.py")],
    pathex=[str(here)],
    excludes=["tkinter", "_tkinter", "yt_dlp", "pytest", "IPython", "matplotlib", "scipy", "pandas"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="pianovideo",
    console=True,  # it talks over stdin / stdout; the app starts it with the window hidden
    upx=False,
)
coll = COLLECT(exe, a.binaries, a.datas, name="pianovideo", upx=False)
