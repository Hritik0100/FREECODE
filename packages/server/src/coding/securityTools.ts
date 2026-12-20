import { readFileSync } from "node:fs";

/**
 * Pentest / security tool inventory for Parrot OS, Kali, generic Linux, macOS
 * and Windows (WSL/Git Bash). The agent uses this to see what is installed
 * before choosing a workflow instead of assuming a tool exists.
 */

export type SecurityToolCategory =
  | "Recon / OSINT"
  | "Web"
  | "Exploitation"
  | "Passwords"
  | "Wireless"
  | "Sniffing / MITM"
  | "Active Directory / Post"
  | "Forensics / Reversing"
  | "Crypto / Stego";

export type SecurityToolSpec = {
  name: string;
  category: SecurityToolCategory;
  /** Debian/Parrot/Kali package that provides the binary, when known. */
  pkg?: string;
  note?: string;
};

export const SECURITY_TOOLS: SecurityToolSpec[] = [
  // Recon / OSINT
  { name: "nmap", category: "Recon / OSINT", pkg: "nmap" },
  { name: "masscan", category: "Recon / OSINT", pkg: "masscan" },
  { name: "zmap", category: "Recon / OSINT", pkg: "zmap" },
  { name: "netdiscover", category: "Recon / OSINT", pkg: "netdiscover" },
  { name: "arp-scan", category: "Recon / OSINT", pkg: "arp-scan" },
  { name: "traceroute", category: "Recon / OSINT", pkg: "traceroute" },
  { name: "whois", category: "Recon / OSINT", pkg: "whois" },
  { name: "dig", category: "Recon / OSINT", pkg: "dnsutils" },
  { name: "nslookup", category: "Recon / OSINT", pkg: "dnsutils" },
  { name: "dnsrecon", category: "Recon / OSINT", pkg: "dnsrecon" },
  { name: "dnsenum", category: "Recon / OSINT", pkg: "dnsenum" },
  { name: "fierce", category: "Recon / OSINT", pkg: "fierce" },
  { name: "theHarvester", category: "Recon / OSINT", pkg: "theharvester" },
  { name: "subfinder", category: "Recon / OSINT", pkg: "subfinder" },
  { name: "amass", category: "Recon / OSINT", pkg: "amass" },
  { name: "recon-ng", category: "Recon / OSINT", pkg: "recon-ng" },
  { name: "spiderfoot", category: "Recon / OSINT", pkg: "spiderfoot" },
  { name: "whatweb", category: "Recon / OSINT", pkg: "whatweb" },
  { name: "wafw00f", category: "Recon / OSINT", pkg: "wafw00f" },
  { name: "shodan", category: "Recon / OSINT", pkg: "shodan" },
  { name: "curl", category: "Recon / OSINT", pkg: "curl" },
  { name: "wget", category: "Recon / OSINT", pkg: "wget" },

  // Web
  { name: "burpsuite", category: "Web", pkg: "burpsuite" },
  { name: "zaproxy", category: "Web", pkg: "zaproxy" },
  { name: "ffuf", category: "Web", pkg: "ffuf" },
  { name: "gobuster", category: "Web", pkg: "gobuster" },
  { name: "dirb", category: "Web", pkg: "dirb" },
  { name: "dirsearch", category: "Web", pkg: "dirsearch" },
  { name: "feroxbuster", category: "Web", pkg: "feroxbuster" },
  { name: "wfuzz", category: "Web", pkg: "wfuzz" },
  { name: "nikto", category: "Web", pkg: "nikto" },
  { name: "sqlmap", category: "Web", pkg: "sqlmap" },
  { name: "wpscan", category: "Web", pkg: "wpscan" },
  { name: "nuclei", category: "Web", pkg: "nuclei" },
  { name: "httpx", category: "Web", pkg: "httpx-toolkit", note: "ProjectDiscovery httpx (not Python httpx)" },
  { name: "katana", category: "Web", pkg: "katana" },
  { name: "dalfox", category: "Web", pkg: "dalfox" },
  { name: "commix", category: "Web", pkg: "commix" },
  { name: "xsser", category: "Web", pkg: "xsser" },
  { name: "arjun", category: "Web", pkg: "arjun" },
  { name: "jwt_tool", category: "Web", pkg: "jwt-tool" },
  { name: "wapiti", category: "Web", pkg: "wapiti" },

  // Exploitation
  { name: "msfconsole", category: "Exploitation", pkg: "metasploit-framework" },
  { name: "msfvenom", category: "Exploitation", pkg: "metasploit-framework" },
  { name: "msfdb", category: "Exploitation", pkg: "metasploit-framework" },
  { name: "searchsploit", category: "Exploitation", pkg: "exploitdb" },
  { name: "beef-xss", category: "Exploitation", pkg: "beef-xss" },
  { name: "setoolkit", category: "Exploitation", pkg: "set" },
  { name: "routersploit", category: "Exploitation", pkg: "routersploit" },
  { name: "ysoserial", category: "Exploitation", pkg: "ysoserial" },

  // Passwords
  { name: "john", category: "Passwords", pkg: "john" },
  { name: "hashcat", category: "Passwords", pkg: "hashcat" },
  { name: "hydra", category: "Passwords", pkg: "hydra" },
  { name: "medusa", category: "Passwords", pkg: "medusa" },
  { name: "ncrack", category: "Passwords", pkg: "ncrack" },
  { name: "crunch", category: "Passwords", pkg: "crunch" },
  { name: "cewl", category: "Passwords", pkg: "cewl" },
  { name: "hash-identifier", category: "Passwords", pkg: "hash-identifier" },
  { name: "ophcrack", category: "Passwords", pkg: "ophcrack" },

  // Wireless
  { name: "aircrack-ng", category: "Wireless", pkg: "aircrack-ng" },
  { name: "airmon-ng", category: "Wireless", pkg: "aircrack-ng" },
  { name: "airodump-ng", category: "Wireless", pkg: "aircrack-ng" },
  { name: "aireplay-ng", category: "Wireless", pkg: "aircrack-ng" },
  { name: "kismet", category: "Wireless", pkg: "kismet" },
  { name: "wifite", category: "Wireless", pkg: "wifite" },
  { name: "reaver", category: "Wireless", pkg: "reaver" },
  { name: "bully", category: "Wireless", pkg: "bully" },
  { name: "hcxdumptool", category: "Wireless", pkg: "hcxdumptool" },
  { name: "hcxpcapngtool", category: "Wireless", pkg: "hcxtools" },
  { name: "hcxhashtool", category: "Wireless", pkg: "hcxtools" },
  { name: "macchanger", category: "Wireless", pkg: "macchanger" },

  // Sniffing / MITM
  { name: "tcpdump", category: "Sniffing / MITM", pkg: "tcpdump" },
  { name: "tshark", category: "Sniffing / MITM", pkg: "tshark" },
  { name: "wireshark", category: "Sniffing / MITM", pkg: "wireshark" },
  { name: "ettercap", category: "Sniffing / MITM", pkg: "ettercap-text-only" },
  { name: "bettercap", category: "Sniffing / MITM", pkg: "bettercap" },
  { name: "responder", category: "Sniffing / MITM", pkg: "responder" },
  { name: "mitmproxy", category: "Sniffing / MITM", pkg: "mitmproxy" },
  { name: "arpspoof", category: "Sniffing / MITM", pkg: "dsniff" },
  { name: "sslstrip", category: "Sniffing / MITM", pkg: "sslstrip" },

  // Active Directory / Post-exploitation
  { name: "impacket-smbserver", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "impacket-psexec", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "impacket-wmiexec", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "impacket-secretsdump", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "impacket-GetNPUsers", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "impacket-GetUserSPNs", category: "Active Directory / Post", pkg: "impacket-scripts" },
  { name: "netexec", category: "Active Directory / Post", pkg: "netexec" },
  { name: "crackmapexec", category: "Active Directory / Post", pkg: "crackmapexec" },
  { name: "evil-winrm", category: "Active Directory / Post", pkg: "evil-winrm" },
  { name: "smbclient", category: "Active Directory / Post", pkg: "smbclient" },
  { name: "smbmap", category: "Active Directory / Post", pkg: "smbmap" },
  { name: "enum4linux", category: "Active Directory / Post", pkg: "enum4linux" },
  { name: "enum4linux-ng", category: "Active Directory / Post", pkg: "enum4linux-ng" },
  { name: "ldapsearch", category: "Active Directory / Post", pkg: "ldap-utils" },
  { name: "bloodhound-python", category: "Active Directory / Post", pkg: "bloodhound.py" },
  { name: "rpcclient", category: "Active Directory / Post", pkg: "smbclient" },
  { name: "nbtscan", category: "Active Directory / Post", pkg: "nbtscan" },
  { name: "onesixtyone", category: "Active Directory / Post", pkg: "onesixtyone" },
  { name: "snmpwalk", category: "Active Directory / Post", pkg: "snmp" },

  // Forensics / Reversing
  { name: "autopsy", category: "Forensics / Reversing", pkg: "autopsy" },
  { name: "fls", category: "Forensics / Reversing", pkg: "sleuthkit" },
  { name: "icat", category: "Forensics / Reversing", pkg: "sleuthkit" },
  { name: "mmls", category: "Forensics / Reversing", pkg: "sleuthkit" },
  { name: "vol", category: "Forensics / Reversing", pkg: "volatility3" },
  { name: "volatility3", category: "Forensics / Reversing", pkg: "volatility3" },
  { name: "binwalk", category: "Forensics / Reversing", pkg: "binwalk" },
  { name: "foremost", category: "Forensics / Reversing", pkg: "foremost" },
  { name: "scalpel", category: "Forensics / Reversing", pkg: "scalpel" },
  { name: "exiftool", category: "Forensics / Reversing", pkg: "libimage-exiftool-perl" },
  { name: "bulk_extractor", category: "Forensics / Reversing", pkg: "bulk-extractor" },
  { name: "strings", category: "Forensics / Reversing", pkg: "binutils" },
  { name: "xxd", category: "Forensics / Reversing", pkg: "xxd" },
  { name: "file", category: "Forensics / Reversing", pkg: "file" },
  { name: "radare2", category: "Forensics / Reversing", pkg: "radare2" },
  { name: "r2", category: "Forensics / Reversing", pkg: "radare2" },
  { name: "rizin", category: "Forensics / Reversing", pkg: "rizin" },
  { name: "ghidra", category: "Forensics / Reversing", pkg: "ghidra" },
  { name: "gdb", category: "Forensics / Reversing", pkg: "gdb" },
  { name: "ltrace", category: "Forensics / Reversing", pkg: "ltrace" },
  { name: "strace", category: "Forensics / Reversing", pkg: "strace" },
  { name: "upx", category: "Forensics / Reversing", pkg: "upx-ucl" },
  { name: "objdump", category: "Forensics / Reversing", pkg: "binutils" },
  { name: "readelf", category: "Forensics / Reversing", pkg: "binutils" },
  { name: "checksec", category: "Forensics / Reversing", pkg: "checksec" },
  { name: "ropper", category: "Forensics / Reversing", pkg: "python3-ropper" },
  { name: "ROPgadget", category: "Forensics / Reversing", pkg: "python3-ropgadget" },
  { name: "patchelf", category: "Forensics / Reversing", pkg: "patchelf" },
  { name: "jadx", category: "Forensics / Reversing", pkg: "jadx" },
  { name: "apktool", category: "Forensics / Reversing", pkg: "apktool" },
  { name: "d2j-dex2jar", category: "Forensics / Reversing", pkg: "dex2jar" },

  // Crypto / Stego
  { name: "openssl", category: "Crypto / Stego", pkg: "openssl" },
  { name: "gpg", category: "Crypto / Stego", pkg: "gnupg" },
  { name: "steghide", category: "Crypto / Stego", pkg: "steghide" },
  { name: "zsteg", category: "Crypto / Stego", pkg: "ruby-zsteg" },
  { name: "stegseek", category: "Crypto / Stego", pkg: "stegseek" },
  { name: "outguess", category: "Crypto / Stego", pkg: "outguess" },
  { name: "sslyze", category: "Crypto / Stego", pkg: "sslyze" },
  { name: "sslscan", category: "Crypto / Stego", pkg: "sslscan" },
  { name: "testssl", category: "Crypto / Stego", pkg: "testssl.sh" },
];

export const SECURITY_CATEGORIES: SecurityToolCategory[] = [
  "Recon / OSINT",
  "Web",
  "Exploitation",
  "Passwords",
  "Wireless",
  "Sniffing / MITM",
  "Active Directory / Post",
  "Forensics / Reversing",
  "Crypto / Stego",
];

export type DetectedSecurityTool = SecurityToolSpec & { installed: boolean; path: string | null };

export type SecurityToolReport = {
  platform: string;
  arch: string;
  distro: string;
  isParrot: boolean;
  installed: number;
  total: number;
  tools: DetectedSecurityTool[];
};

function distroName(): { name: string; isParrot: boolean } {
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(text)?.[1]?.trim() ?? "";
    if (pretty) return { name: pretty, isParrot: /parrot/i.test(text) };
  } catch {
    // not Linux / no os-release
  }
  if (process.platform === "darwin") return { name: "macOS", isParrot: false };
  if (process.platform === "win32") return { name: "Windows", isParrot: false };
  return { name: "Linux", isParrot: false };
}

export function detectSecurityTools(filter = ""): SecurityToolReport {
  const query = filter.trim().toLowerCase();
  const specs = query
    ? SECURITY_TOOLS.filter(
        (tool) =>
          tool.name.toLowerCase().includes(query) ||
          tool.category.toLowerCase().includes(query) ||
          (tool.pkg ?? "").toLowerCase().includes(query),
      )
    : SECURITY_TOOLS;
  const tools: DetectedSecurityTool[] = specs.map((tool) => {
    const path = Bun.which(tool.name);
    return { ...tool, installed: !!path, path: path ?? null };
  });
  const distro = distroName();
  return {
    platform: process.platform,
    arch: process.arch,
    distro: distro.name,
    isParrot: distro.isParrot,
    installed: tools.filter((tool) => tool.installed).length,
    total: tools.length,
    tools,
  };
}

export function formatSecurityToolsReport(filter = "", options: { onlyInstalled?: boolean; verbose?: boolean } = {}): string {
  const report = detectSecurityTools(filter);
  const lines: string[] = [
    `environment: ${report.distro} (${report.platform}/${report.arch})${report.isParrot ? " · Parrot OS detected" : ""}`,
    `installed: ${report.installed}/${report.total}${filter.trim() ? ` matching "${filter.trim()}"` : ""}`,
  ];
  for (const category of SECURITY_CATEGORIES) {
    const group = report.tools.filter((tool) => tool.category === category && (!options.onlyInstalled || tool.installed));
    if (!group.length) continue;
    lines.push("", `# ${category}`);
    for (const tool of group) {
      const mark = tool.installed ? "✓" : "✗";
      const path = options.verbose && tool.path ? `  ${tool.path}` : "";
      const pkg = !tool.installed && tool.pkg ? `  (apt: ${tool.pkg})` : "";
      lines.push(`${mark} ${tool.name}${path}${pkg}`);
    }
  }
  if (!report.total) lines.push("", "no matching tools");
  if (report.installed === 0 && report.total > 0) {
    lines.push(
      "",
      report.isParrot || report.platform === "linux"
        ? "No pentest tools found yet. On Parrot/Kali/Debian: sudo apt update && sudo apt install -y <package> (or the parrot-tools-* metapackages)."
        : "No pentest tools found yet. Install with your platform package manager (brew/apt/winget/pipx) or use the bundled bash tool for scripts.",
    );
  }
  return lines.join("\n");
}

export function securityToolInstallHint(): string {
  if (process.platform === "win32") {
    return "Use winget/choco/pipx or WSL for Parrot/Kali tools; check `security_tools` for what is available.";
  }
  if (process.platform === "darwin") {
    return "Install missing tools with `brew install <pkg>` or `pipx install <pkg>`.";
  }
  return "On Parrot/Kali/Debian install missing tools with `sudo apt update && sudo apt install -y <pkg>` or install a parrot-tools-* metapackage.";
}
