import { win32 } from "path";
import { execFile } from "./shell";
import { failed } from "./errorable";

// Constant script; the path is data in the child environment, never PowerShell source.
const protectDirectory = `
$ErrorActionPreference = 'Stop'
$directory = Get-Item -LiteralPath $env:AKS_PRIVATE_TEMP_DIRECTORY -Force
if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point refused' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
$directory.SetAccessControl($acl)
$actual = $directory.GetAccessControl()
$rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1) { throw 'Private ACL verification failed' }
$access = $rules[0]
if ($access.IdentityReference.Value -ne $sid.Value -or $access.IsInherited -or $access.AccessControlType -ne 'Allow' -or $access.FileSystemRights -ne 'FullControl' -or $access.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $access.PropagationFlags -ne 'None') { throw 'Private ACL verification failed' }
`;

/** Remove inherited access before any sensitive files are created on Windows. */
export async function protectWindowsTempDirectory(directory: string): Promise<void> {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.windir;
    if (!systemRoot || !win32.isAbsolute(systemRoot)) {
        throw new Error("Unable to locate Windows system tools for private temporary storage.");
    }
    const result = await execFile(
        win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(protectDirectory, "utf16le").toString("base64"),
        ],
        { envAdditions: { AKS_PRIVATE_TEMP_DIRECTORY: directory } },
    );
    if (failed(result)) {
        throw new Error("Unable to establish private Windows temporary storage; credentials were not written.");
    }
}
