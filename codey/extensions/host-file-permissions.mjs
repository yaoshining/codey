// Codey's host settings use POSIX permissions or Windows DACLs, never fake POSIX mode bits on Windows.
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";

const windows = process.platform === "win32";
const aclCheck = String.raw`
$ErrorActionPreference = 'Stop'
# The Windows PowerShell executable uses .NET Framework. Reading ACLs directly
# avoids PowerShell's inferred module path, which may be inherited from pwsh.
$target = $env:CODEY_ACL_TARGET
$attributes = [IO.File]::GetAttributes($target)
if ($attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
$acl = if ($attributes -band [IO.FileAttributes]::Directory) {
    [IO.Directory]::GetAccessControl($target)
} else {
    [IO.File]::GetAccessControl($target)
}
$sidType = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
if ($acl.GetOwner($sidType).Value -notin $trusted) { exit 3 }
# Null DACL grants full access to everyone. Do not mistake it for an empty DACL.
if (-not ($null -ne ([Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)).DiscretionaryAcl)) { exit 4 }
foreach ($ace in $acl.GetAccessRules($true, $true, $sidType)) {
    if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -in $trusted) { continue }
    # Creator Owner is a placeholder substituted with the child's trusted owner.
    if ($ace.IdentityReference.Value -eq 'S-1-3-0' -and ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
    if ($env:CODEY_ACL_PRIVATE -eq '1') { exit 5 }
    # Write/append, attributes, delete, change permissions/ownership, generic write/all.
    if (([long]$ace.FileSystemRights -band 0x500D0156) -ne 0) { exit 6 }
}
exit 0
`;

export function hostFilePermissions(path, stat, privateFile = false) {
	if (!windows) return stat.uid === process.getuid() && !(stat.mode & (privateFile ? 0o077 : 0o022));
	try {
		const link = lstatSync(path);
		if (link.isSymbolicLink() || link.dev !== stat.dev || link.ino !== stat.ino) return false;
		const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(aclCheck, "utf16le").toString("base64")], {
			env: { ...process.env, CODEY_ACL_TARGET: path, CODEY_ACL_PRIVATE: privateFile ? "1" : "0" },
			stdio: ["ignore", "ignore", "pipe"], windowsHide: true, timeout: 8000,
		});
		return true;
	} catch (error) {
		// Diagnostics are opt-in, and never contain credential file contents.
		if (process.env.CODEY_DEBUG_WINDOWS_ACL === "1") {
			console.error(`[Codey ACL] ${error.code ?? error.status ?? "unknown"}: ${error.stderr?.toString().trim() ?? ""}`);
		}
		return false;
	}
}

export function requirePrivateWindowsDirectory(path) {
	if (windows && !hostFilePermissions(path, lstatSync(path), true)) {
		throw new Error("Codey needs a private Windows settings directory. Check its access permissions.");
	}
}
