---
name: ctf
description: "Solve CTF challenges end to end — web, pwn, reversing, crypto, forensics, misc/OSINT. Use when a flag, exploit, or challenge target is involved."
---

# CTF

Work like an operator: identify the category fast, get the artifacts, prove each step, and keep the flag backed by a command and its output.

## 1. Read the challenge, not the tools

Write down: target (URL/host/file), category, what is being asked, any hint, and the flag format. Then pick the shortest path:

- **web** → does the app trust input? Look at cookies, JWTs, query params, uploads, SSRF, template injection, SQLi, IDOR, robots/source maps, exposed `.git`.
- **pwn** → `checksec`, protections (NX/PIE/canary/RELRO), crash input, offset, control target.
- **rev** → what does the binary check? Trace the comparison, do not dump every function.
- **crypto** → identify the primitive, look for reused nonce/small exponent/oracle, then script it.
- **forensics** → `file`, `binwalk -e`, `exiftool`, `strings -el`, carve, timeline.
- **misc/osint** → hidden data in images/audio/headers, then search.

## 2. Set up the workspace

```bash
mkdir -p work && cd work
bash -c 'file * ; ls -la'
python3 -m venv .venv && . .venv/bin/activate && pip install pwntools requests pycryptodome
```

Install missing tools with the system package manager instead of giving up (`brew install nmap ffuf jq binwalk` on macOS, `apt install ...` on Linux). Record installs in notes.

## 3. Long work goes to the background

Scans, fuzzing, brute force, decompilation and server processes never block a turn:

```
bash { command: "ffuf -u https://target/FUZZ -w wordlist.txt -mc 200", background: true, description: "content discovery" }
jobs { action: "log", id: "j3" }
jobs { action: "kill", id: "j3" }
```

## 4. Common commands

```bash
nmap -sV -sC -p- target            # recon
curl -i -X POST -d 'a=b' url       # poke endpoints
ffuf -u https://target/FUZZ -w wl  # dirs/params
sqlmap -u 'url?id=1' --batch --dbs
readelf -hW ./bin ; objdump -d ./bin | head -200
r2 -A ./bin -q -c 'afl; pdf @ main'
gdb -q ./bin -ex 'checksec' -ex 'run' -ex 'bt'
binwalk -e file.bin ; exiftool img.png ; zsteg img.png
```

Python is the glue: pwntools for interaction, requests for web logic, sympy for crypto.

## 5. Rules that keep it useful

- One hypothesis per test, and keep the command that proved it.
- Write reusable scripts in the workspace (`solve.py`) instead of retyping payloads.
- If a path is a dead end after two attempts, restate what you know and switch technique.
- Finish with: `flag: <value>` plus the evidence (command output or file path). If a step failed, say which one and what you tried.
