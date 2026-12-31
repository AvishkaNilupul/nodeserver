#!/usr/bin/env python3
"""Install an already-verified private TikTok runtime as a macOS user service.

Run from the user's Terminal. Never run this against an active source worker.
No account/session data belongs in the source repository.
"""
import argparse
import fcntl
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import venv

LABEL = 'com.redeemer.tiktok-api'

def install(staged, wheels, dest):
    if sys.platform != 'darwin':
        raise ValueError('This installer requires macOS')
    staged, wheels, dest = staged.resolve(), wheels.resolve(), dest.expanduser().resolve()
    plist = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
    if dest.exists() or plist.exists():
        raise ValueError('Existing runtime/service must be reviewed before replacement')
    states = sorted((staged / 'accounts').glob('tiktok-*'))
    if not states:
        raise ValueError('No enrolled sessions')
    for state in states:
        for name in ('session.enc', 'session.key'):
            p = state / name
            if not p.is_file() or p.is_symlink() or p.stat().st_mode & 0o077:
                raise ValueError('Expected private encrypted sessions and keys')
    os.umask(0o077)
    with (staged / 'accounts/fleet.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Holding the source fleet lock prevents a duplicate source startup.
        shutil.copytree(staged, dest, ignore=shutil.ignore_patterns('__pycache__', '*.lock', '*.pid'))
        (dest / 'disabled').touch(mode=0o600)
        venv.create(dest / '.venv', with_pip=True)
        python = dest / '.venv/bin/python'
        subprocess.run([str(python), '-m', 'pip', 'install', '--no-index', '--find-links', str(wheels),
                        'websocket-client', 'zstandard', 'certifi'], check=True)
        check = subprocess.run([str(python), '-c', 'import api_worker, websocket, zstandard, certifi'],
                               cwd=dest, capture_output=True)
        if check.returncode:
            raise ValueError('Installed runtime failed import verification')
        for p in dest.rglob('*'):
            if not p.is_symlink():
                p.chmod(0o700 if p.is_dir() or p.name.endswith('.sh') else 0o600 if p.suffix in ('.enc', '.key', '.json', '.log') else p.stat().st_mode & ~0o077)
        plist.parent.mkdir(parents=True, exist_ok=True)
        value = {'Label': LABEL, 'ProgramArguments': ['/bin/sh', str(dest/'run-mac.sh')],
                 'WorkingDirectory':str(dest), 'RunAtLoad':True,
                 'KeepAlive':{'SuccessfulExit':False}, 'ThrottleInterval':15,
                 'StandardOutPath':str(dest/'service.log'), 'StandardErrorPath':str(dest/'service.log')}
        with plist.open('wb') as stream:
            plistlib.dump(value, stream)
        plist.chmod(0o600)
        (dest / 'disabled').unlink()
        domain='gui/'+str(os.getuid())
        subprocess.run(['launchctl','enable',domain+'/'+LABEL],check=True)
        subprocess.run(['launchctl','bootstrap',domain,str(plist)],check=True)
    print('TikTok Mac service installed. Keep the OPPO TikTok worker disabled.')
    print('Runtime: '+str(dest))

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--staged-runtime',type=Path,required=True)
    parser.add_argument('--wheelhouse',type=Path,required=True)
    parser.add_argument('--destination',type=Path,default=Path.home()/'.codex/project-memory/nodeserver/tiktok-mac-api')
    args=parser.parse_args()
    try:
        install(args.staged_runtime,args.wheelhouse,args.destination)
    except Exception as e:
        print('TikTok installation stopped: '+type(e).__name__+': '+str(e),file=sys.stderr)
        raise SystemExit(1)
