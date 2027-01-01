// Git Bash has no POSIX process groups. Keep an unnamed Windows Job Object in a detached supervisor on the
// target machine. Only that supervisor can terminate the job: never signal a persisted, possibly reused PID.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$dir = $env:JOB_NATIVE_DIR
function record($name, $value) {
    [IO.File]::WriteAllText("$dir\$name.tmp", [string]$value)
    [IO.File]::Move("$dir\$name.tmp", "$dir\$name")
}
Add-Type -Name Tree -Namespace Jobs -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
[DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, IntPtr length);
[StructLayout(LayoutKind.Sequential)] struct Accounting {
    public long user, kernel, periodUser, periodKernel;
    public uint faults, total, active, terminated;
}
public static bool Empty(IntPtr job) {
    Accounting info;
    if (!QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
        throw new InvalidOperationException("Cannot query job");
    return info.active == 0;
}
'@
$job = [Jobs.Tree]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'Cannot create job' }
record pid $PID
record born ([Diagnostics.Process]::GetCurrentProcess().StartTime.ToFileTimeUtc())
if (![IO.Directory]::Exists($env:JOB_CWD)) {
    Write-Output "cannot enter $env:JOB_CWD"
    record exit 127
    exit
}
# Feed the command only after admission to the job, so even short-lived parents cannot leave children outside it.
$info = New-Object Diagnostics.ProcessStartInfo($env:JOB_BASH, '--noprofile --norc -s')
$info.WorkingDirectory = $env:JOB_CWD
$info.UseShellExecute = $false
$info.RedirectStandardInput = $true
$info.CreateNoWindow = $true
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
$child = [Diagnostics.Process]::Start($info)
try {
    if (![Jobs.Tree]::AssignProcessToJobObject($job, $child.Handle)) { throw 'Cannot own job tree' }
    $child.StandardInput.Write('exec "$BASH" -c "$JOB_CMD" </dev/null')
} finally { $child.StandardInput.Close() }
record ready 1
# Bash can exit before its children. Keep accepting stop requests until the whole job has ended.
while (![Jobs.Tree]::Empty($job)) {
    if ([IO.File]::Exists("$dir\stop")) {
        if (![Jobs.Tree]::TerminateJobObject($job, 1)) { throw 'Cannot terminate job' }
        for ($i = 0; $i -lt 50; $i++) {
            if ([Jobs.Tree]::Empty($job)) { record stopped 1; exit }
            Start-Sleep -Milliseconds 50
        }
        throw 'Job did not empty'
    }
    Start-Sleep -Milliseconds 100
}
$child.WaitForExit()
record exit $child.ExitCode
`;

export const WINDOWS_START = `
set -e
dir="\${XDG_STATE_HOME:-$HOME/.local/state}/pi-roam-jobs/$JOB_TOKEN/$JOB_ID"
mkdir -p "$(dirname "$dir")"
mkdir "$dir"
export JOB_NATIVE_DIR="$(cygpath -aw "$dir")" JOB_BASH="$(cygpath -aw "$BASH")"
nohup powershell.exe -NoProfile -NonInteractive -Command '${supervisor.replaceAll("'", "'\\''")}' > "$dir/log" 2>&1 < /dev/null &
launcher=$!
while [ ! -f "$dir/ready" ] && [ ! -f "$dir/exit" ]; do
    kill -0 "$launcher" 2>/dev/null || { [ -f "$dir/exit" ] || exit 1; }
    sleep 0.05
done
printf 'JOB %s %s\\n' "$(cat "$dir/pid")" "$dir"
`;

export const WINDOWS_STATE = `
if [ -f "$JOB_DIR/stopped" ]; then echo 'STATE stopped'
elif [ -f "$JOB_DIR/exit" ]; then printf 'STATE exit %s\\n' "$(cat "$JOB_DIR/exit")"
else
    JOB_BORN="$(cat "$JOB_DIR/born")" powershell.exe -NoProfile -NonInteractive -Command '
        $p = Get-Process -Id $env:JOB_PID -ErrorAction SilentlyContinue
        if ($p -and $p.StartTime.ToFileTimeUtc() -eq $env:JOB_BORN) { "STATE running" } else { "STATE gone" }
    ' || exit 1
fi
`;

export const WINDOWS_STOP = `
: > "$JOB_DIR/stop" || exit 1
for ((i=0; i<80; i++)); do
    [ ! -f "$JOB_DIR/stopped" ] || exit 0
    [ ! -f "$JOB_DIR/exit" ] || break
    sleep 0.05
done
exit 1
`;
