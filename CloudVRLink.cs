using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("CloudVR Link")]
[assembly: AssemblyDescription("Self-contained ALVR bridge for Windows")]
[assembly: AssemblyCompany("CloudVR Link")]
[assembly: AssemblyProduct("CloudVR Link")]
[assembly: AssemblyVersion("0.12.2.0")]
[assembly: AssemblyFileVersion("0.12.2.0")]

internal static class CloudVRLink
{
    private const string KeyMagic = "CLOUDVR-LINK-KEY-V1";
    private const string KeyFileName = "key.txt";
    private const string StatusUrl = "http://127.0.0.1:32145/";

    [STAThread]
    private static int Main(string[] args)
    {
        Options options;
        try
        {
            options = Options.Parse(args);
        }
        catch (ArgumentException ex)
        {
            ShowError(ex.Message, false);
            return 2;
        }

        if (options.SelfTest)
            return RunSelfTest() ? 0 : 1;

        if (!Environment.Is64BitOperatingSystem || !Environment.Is64BitProcess)
        {
            ShowError("CloudVR Link requires 64-bit Windows.", options.Headless);
            return 1;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        string appDirectory = Path.GetDirectoryName(Application.ExecutablePath);
        if (String.IsNullOrEmpty(appDirectory))
            appDirectory = Environment.CurrentDirectory;

        string role = options.Role ?? DetectRole(appDirectory);
        KeyResult key = LoadOrCreateKey(appDirectory, role);

        try
        {
            if (key.State == KeyState.Created)
            {
                ShowInformation(
                    "Copy key.txt to the CloudVR Link folder on GFN, then restart CloudVR Link on both computers.\r\n\r\n" +
                    "The VR bridge was not started on this first launch.\r\n\r\n" +
                    "Connection ID: " + key.Fingerprint,
                    "Connection key created",
                    options.Headless);
                return 0;
            }

            if (key.State == KeyState.Missing)
            {
                ShowInformation(
                    "Run CloudVR Link on the main PC and copy key.txt beside CloudVRLink.exe on GFN.\r\n\r\n" +
                    "The VR bridge was not started.",
                    "Connection key required",
                    options.Headless);
                return 0;
            }

            if (key.State == KeyState.Invalid)
            {
                string instruction = role == "gfn"
                    ? "Replace key.txt with the file created by CloudVR Link on the main PC."
                    : "Delete the invalid key.txt, run CloudVR Link once to create a new one, and copy it to GFN.";
                ShowError("key.txt is invalid.\r\n\r\n" + instruction, options.Headless);
                return 1;
            }

            if (key.State == KeyState.Error)
            {
                ShowError(key.ErrorMessage, options.Headless);
                return 1;
            }

            // Exercise both independent derivations before starting. The values are never displayed or logged.
            string derived9943 = DeriveHolesailSecret(key.Secret, "9943", "alvr9943-");
            string derived9944 = DeriveHolesailSecret(key.Secret, "9944", "alvr9944-");
            if (String.Equals(derived9943, derived9944, StringComparison.Ordinal))
                throw new CryptographicException("Connection key derivation failed.");
            derived9943 = null;
            derived9944 = null;

            string runtimeDirectory;
            if (options.Headless)
            {
                runtimeDirectory = RuntimePayload.Prepare(role);
            }
            else
            {
                using (PreparingForm preparing = new PreparingForm(role))
                {
                    Application.Run(preparing);
                    if (preparing.Error != null)
                        throw preparing.Error;
                    runtimeDirectory = preparing.RuntimeDirectory;
                }
            }

            using (BridgeProcess bridge = BridgeProcess.Start(runtimeDirectory, appDirectory, role))
            {
                if (options.Headless)
                {
                    if (options.TestTimeoutMilliseconds > 0)
                    {
                        if (!bridge.Process.WaitForExit(options.TestTimeoutMilliseconds))
                            bridge.Stop();
                    }
                    else
                    {
                        bridge.Process.WaitForExit();
                    }
                    return bridge.Process.HasExited ? bridge.Process.ExitCode : 0;
                }

                using (StatusForm form = new StatusForm(bridge, role, key.Fingerprint))
                    Application.Run(form);
            }

            return 0;
        }
        catch (Exception ex)
        {
            ShowError("CloudVR Link could not start.\r\n\r\n" + SafeMessage(ex), options.Headless);
            return 1;
        }
        finally
        {
            if (key.Secret != null)
                Array.Clear(key.Secret, 0, key.Secret.Length);
        }
    }

    private static string DetectRole(string appDirectory)
    {
        string executable = Path.GetFullPath(Application.ExecutablePath);
        string haystack = (executable + "|" + Environment.CurrentDirectory + "|" + appDirectory).ToLowerInvariant();
        if (haystack.Contains("salsanow") || Directory.Exists(@"I:\Apps\SalsaNOW"))
            return "gfn";

        string root = Path.GetPathRoot(executable);
        if (!String.IsNullOrEmpty(root) && root.Length >= 1)
        {
            char drive = Char.ToLowerInvariant(root[0]);
            if (drive >= 'i' && drive <= 'z')
                return "gfn";
        }

        return "laptop";
    }

    private static KeyResult LoadOrCreateKey(string appDirectory, string role)
    {
        string keyPath = Path.Combine(appDirectory, KeyFileName);
        if (!File.Exists(keyPath))
        {
            if (role == "gfn")
                return new KeyResult(KeyState.Missing, null, null, null);

            byte[] secret = new byte[32];
            using (RandomNumberGenerator random = RandomNumberGenerator.Create())
                random.GetBytes(secret);

            string body = KeyMagic + "\r\nSECRET=" + ToHex(secret) + "\r\n";
            try
            {
                using (FileStream stream = new FileStream(keyPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
                using (StreamWriter writer = new StreamWriter(stream, new UTF8Encoding(false)))
                    writer.Write(body);
            }
            catch (Exception ex)
            {
                Array.Clear(secret, 0, secret.Length);
                return new KeyResult(
                    KeyState.Error,
                    null,
                    null,
                    "Could not create key.txt beside CloudVRLink.exe.\r\n\r\n" + SafeMessage(ex));
            }

            return new KeyResult(KeyState.Created, secret, Fingerprint(secret), null);
        }

        try
        {
            FileInfo info = new FileInfo(keyPath);
            if (info.Length <= 0 || info.Length > 4096)
                return new KeyResult(KeyState.Invalid, null, null, null);

            string text;
            using (StreamReader reader = new StreamReader(keyPath, Encoding.UTF8, true))
                text = reader.ReadToEnd();

            byte[] parsed;
            if (!TryParseKey(text, out parsed))
                return new KeyResult(KeyState.Invalid, null, null, null);

            return new KeyResult(KeyState.Valid, parsed, Fingerprint(parsed), null);
        }
        catch (Exception ex)
        {
            return new KeyResult(
                KeyState.Error,
                null,
                null,
                "Could not read key.txt.\r\n\r\n" + SafeMessage(ex));
        }
    }

    private static bool TryParseKey(string text, out byte[] secret)
    {
        secret = null;
        if (text == null)
            return false;

        text = text.TrimStart('\uFEFF');
        string[] raw = text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
        string first = null;
        string second = null;
        int count = 0;
        foreach (string item in raw)
        {
            string line = item.Trim();
            if (line.Length == 0)
                continue;
            count++;
            if (count == 1) first = line;
            if (count == 2) second = line;
        }

        if (count != 2 || first != KeyMagic || second == null || !second.StartsWith("SECRET=", StringComparison.Ordinal))
            return false;

        string hex = second.Substring(7);
        if (hex.Length != 64)
            return false;

        byte[] bytes = new byte[32];
        for (int i = 0; i < bytes.Length; i++)
        {
            int high = HexValue(hex[i * 2]);
            int low = HexValue(hex[i * 2 + 1]);
            if (high < 0 || low < 0)
                return false;
            bytes[i] = (byte)((high << 4) | low);
        }

        secret = bytes;
        return true;
    }

    private static int HexValue(char value)
    {
        if (value >= '0' && value <= '9') return value - '0';
        if (value >= 'a' && value <= 'f') return value - 'a' + 10;
        if (value >= 'A' && value <= 'F') return value - 'A' + 10;
        return -1;
    }

    private static string Fingerprint(byte[] secret)
    {
        byte[] hash;
        using (SHA256 sha = SHA256.Create())
            hash = sha.ComputeHash(secret);
        string shortHex = ToHex(hash).Substring(0, 12);
        Array.Clear(hash, 0, hash.Length);
        return shortHex.Substring(0, 4) + "-" + shortHex.Substring(4, 4) + "-" + shortHex.Substring(8, 4);
    }

    private static string DeriveHolesailSecret(byte[] master, string label, string prefix)
    {
        byte[] digest;
        using (HMACSHA256 hmac = new HMACSHA256(master))
            digest = hmac.ComputeHash(Encoding.UTF8.GetBytes("CloudVRLink|Holesail|" + label));
        string value = prefix + ToHex(digest).ToLowerInvariant().Substring(0, 40);
        Array.Clear(digest, 0, digest.Length);
        return value;
    }

    private static string ToHex(byte[] bytes)
    {
        StringBuilder builder = new StringBuilder(bytes.Length * 2);
        foreach (byte value in bytes)
            builder.Append(value.ToString("X2"));
        return builder.ToString();
    }

    private static bool RunSelfTest()
    {
        byte[] master = new byte[32];
        for (int i = 0; i < master.Length; i++) master[i] = (byte)i;

        string laptop9943 = DeriveHolesailSecret(master, "9943", "alvr9943-");
        string laptop9944 = DeriveHolesailSecret(master, "9944", "alvr9944-");
        string gfn9943 = DeriveHolesailSecret(master, "9943", "alvr9943-");
        string gfn9944 = DeriveHolesailSecret(master, "9944", "alvr9944-");

        string text = KeyMagic + "\r\nSECRET=" + ToHex(master) + "\r\n";
        byte[] parsed;
        bool valid = TryParseKey(text, out parsed);
        bool ok = valid &&
                  laptop9943 == gfn9943 &&
                  laptop9944 == gfn9944 &&
                  laptop9943 != laptop9944 &&
                  Fingerprint(master) == Fingerprint(parsed);

        Array.Clear(master, 0, master.Length);
        if (parsed != null) Array.Clear(parsed, 0, parsed.Length);
        return ok;
    }

    private static void ShowInformation(string message, string title, bool headless)
    {
        if (!headless)
            MessageBox.Show(message, title, MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private static void ShowError(string message, bool headless)
    {
        if (!headless)
            MessageBox.Show(message, "CloudVR Link", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    private static string SafeMessage(Exception ex)
    {
        return ex == null || String.IsNullOrWhiteSpace(ex.Message) ? "Unknown error." : ex.Message;
    }

    private enum KeyState { Valid, Created, Missing, Invalid, Error }

    private sealed class KeyResult
    {
        internal readonly KeyState State;
        internal readonly byte[] Secret;
        internal readonly string Fingerprint;
        internal readonly string ErrorMessage;

        internal KeyResult(KeyState state, byte[] secret, string fingerprint, string errorMessage)
        {
            State = state;
            Secret = secret;
            Fingerprint = fingerprint;
            ErrorMessage = errorMessage;
        }
    }

    private sealed class Options
    {
        internal string Role;
        internal bool Headless;
        internal bool SelfTest;
        internal int TestTimeoutMilliseconds;

        internal static Options Parse(string[] args)
        {
            Options options = new Options();
            foreach (string arg in args)
            {
                if (arg.StartsWith("--role=", StringComparison.OrdinalIgnoreCase))
                {
                    string role = arg.Substring(7).ToLowerInvariant();
                    if (role != "laptop" && role != "gfn")
                        throw new ArgumentException("--role must be either laptop or gfn.");
                    options.Role = role;
                }
                else if (arg.Equals("--no-browser", StringComparison.OrdinalIgnoreCase))
                {
                    // Retained as a harmless compatibility option. CloudVR Link no longer opens a browser.
                }
                else if (arg.Equals("--headless", StringComparison.OrdinalIgnoreCase))
                {
                    options.Headless = true;
                }
                else if (arg.Equals("--self-test", StringComparison.OrdinalIgnoreCase))
                {
                    options.SelfTest = true;
                    options.Headless = true;
                }
                else if (arg.StartsWith("--test-timeout-ms=", StringComparison.OrdinalIgnoreCase))
                {
                    int timeout;
                    if (!Int32.TryParse(arg.Substring(18), out timeout) || timeout < 100)
                        throw new ArgumentException("--test-timeout-ms must be at least 100.");
                    options.TestTimeoutMilliseconds = timeout;
                }
                else
                {
                    throw new ArgumentException("Unknown option: " + arg);
                }
            }
            return options;
        }
    }

    private sealed class PreparingForm : Form
    {
        private readonly string _role;
        internal string RuntimeDirectory;
        internal Exception Error;

        internal PreparingForm(string role)
        {
            _role = role;
            Text = "CloudVR Link";
            ClientSize = new Size(420, 125);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Controls.Add(new Label
            {
                AutoSize = false,
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleCenter,
                Font = new Font("Segoe UI", 11F),
                Text = "Preparing CloudVR Link...\r\nThis is only needed after an update."
            });
            Shown += async delegate
            {
                try
                {
                    RuntimeDirectory = await Task.Run(() => RuntimePayload.Prepare(_role));
                }
                catch (Exception ex)
                {
                    Error = ex;
                }
                Close();
            };
        }
    }

    private sealed class StatusForm : Form
    {
        private readonly BridgeProcess _bridge;
        private readonly string _role;
        private readonly Label _status;
        private readonly Label _channels;
        private readonly Label _quest;
        private readonly System.Windows.Forms.Timer _timer;
        private bool _checking;
        private bool _closing;

        internal StatusForm(BridgeProcess bridge, string role, string fingerprint)
        {
            _bridge = bridge;
            _role = role;

            Text = "CloudVR Link";
            ClientSize = new Size(500, 300);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;

            Label title = new Label
            {
                Text = "CloudVR Link",
                Font = new Font("Segoe UI Semibold", 19F),
                AutoSize = true,
                Location = new Point(24, 20)
            };
            Label mode = new Label
            {
                Text = "Mode: " + (role == "gfn" ? "GFN" : "Main PC") + "    Connection ID: " + fingerprint,
                Font = new Font("Segoe UI", 10F),
                AutoSize = true,
                Location = new Point(27, 66)
            };
            _status = new Label
            {
                Text = "Starting automatically...",
                Font = new Font("Segoe UI Semibold", 14F),
                ForeColor = Color.DarkOrange,
                AutoSize = true,
                Location = new Point(26, 108)
            };
            _channels = new Label
            {
                Text = "Connection channels: checking...",
                Font = new Font("Segoe UI", 10F),
                AutoSize = true,
                Location = new Point(28, 151)
            };
            _quest = new Label
            {
                Text = role == "gfn" ? "ALVR device IP: 127.0.0.1" : "Quest: searching...",
                Font = new Font("Segoe UI", 10F),
                AutoSize = true,
                Location = new Point(28, 181)
            };
            Label hint = new Label
            {
                Text = "Keep CloudVR Link open on both computers.",
                Font = new Font("Segoe UI", 9.5F),
                AutoSize = true,
                Location = new Point(28, 216)
            };
            Button stopButton = new Button
            {
                Text = "Stop",
                Size = new Size(105, 34),
                Location = new Point(363, 247)
            };

            stopButton.Click += delegate { Close(); };
            Controls.Add(title);
            Controls.Add(mode);
            Controls.Add(_status);
            Controls.Add(_channels);
            Controls.Add(_quest);
            Controls.Add(hint);
            Controls.Add(stopButton);

            _timer = new System.Windows.Forms.Timer { Interval = 800 };
            _timer.Tick += async delegate { await RefreshStatus(); };
            Shown += delegate { _timer.Start(); };
            FormClosing += delegate
            {
                _closing = true;
                _timer.Stop();
                _bridge.Stop();
            };
        }

        private async Task RefreshStatus()
        {
            if (_checking || _closing) return;
            _checking = true;
            try
            {
                if (_bridge.Process.HasExited)
                {
                    _status.Text = "Stopped - restart CloudVR Link";
                    _status.ForeColor = Color.Firebrick;
                    return;
                }

                string json;
                using (TimeoutWebClient client = new TimeoutWebClient(700))
                    json = await client.DownloadStringTaskAsync(new Uri(StatusUrl + "api/status"));

                string prefix = _role == "gfn" ? "gfn" : "laptop";
                bool firstChannel = json.IndexOf("\"" + prefix + "-9943\":\"tunnel connected\"", StringComparison.Ordinal) >= 0;
                bool secondChannel = json.IndexOf("\"" + prefix + "-9944\":\"tunnel connected\"", StringComparison.Ordinal) >= 0;
                int connectedChannels = (firstChannel ? 1 : 0) + (secondChannel ? 1 : 0);
                _channels.Text = "Connection channels: " + connectedChannels + " of 2";

                if (_role == "laptop")
                {
                    bool questConnected = json.IndexOf("\"questStatus\":\"connected\"", StringComparison.Ordinal) >= 0;
                    _quest.Text = questConnected ? "Quest: connected" : "Quest: searching...";
                }

                if (json.IndexOf("\"bridgeReady\":true", StringComparison.Ordinal) >= 0)
                {
                    _status.Text = "Ready";
                    _status.ForeColor = Color.ForestGreen;
                }
                else
                {
                    _status.Text = "Connecting automatically... (" + connectedChannels + "/2)";
                    _status.ForeColor = Color.DarkOrange;
                }
            }
            catch
            {
                if (!_bridge.Process.HasExited)
                {
                    _status.Text = "Starting automatically...";
                    _status.ForeColor = Color.DarkOrange;
                }
            }
            finally
            {
                _checking = false;
            }
        }

    }

    private sealed class TimeoutWebClient : WebClient
    {
        private readonly int _timeout;
        internal TimeoutWebClient(int timeout) { _timeout = timeout; }

        protected override WebRequest GetWebRequest(Uri address)
        {
            WebRequest request = base.GetWebRequest(address);
            request.Timeout = _timeout;
            return request;
        }
    }

    private sealed class BridgeProcess : IDisposable
    {
        internal readonly Process Process;
        private readonly JobObject _job;
        private bool _stopped;

        private BridgeProcess(Process process, JobObject job)
        {
            Process = process;
            _job = job;
        }

        internal static BridgeProcess Start(string runtimeDirectory, string appDirectory, string role)
        {
            string node = Path.Combine(runtimeDirectory, "node.exe");
            string bridge = Path.Combine(runtimeDirectory, "bridge.js");
            ProcessStartInfo info = new ProcessStartInfo
            {
                FileName = node,
                Arguments = Quote(bridge) + " --role=" + role,
                WorkingDirectory = runtimeDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            info.EnvironmentVariables["CVR_APP_DIR"] = appDirectory;
            info.EnvironmentVariables["CVR_LAUNCHED"] = "1";

            Process process = new Process { StartInfo = info, EnableRaisingEvents = true };
            process.OutputDataReceived += delegate { };
            process.ErrorDataReceived += delegate { };

            JobObject job = new JobObject();
            try
            {
                if (!process.Start())
                    throw new InvalidOperationException("The embedded bridge process did not start.");
                job.Assign(process);
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                return new BridgeProcess(process, job);
            }
            catch
            {
                job.Dispose();
                process.Dispose();
                throw;
            }
        }

        internal void Stop()
        {
            if (_stopped) return;
            _stopped = true;

            if (!Process.HasExited)
            {
                try
                {
                    using (TimeoutWebClient client = new TimeoutWebClient(800))
                    {
                        client.Headers[HttpRequestHeader.ContentType] = "application/json";
                        client.UploadString(StatusUrl + "api/shutdown", "POST", "{}");
                    }
                    Process.WaitForExit(1500);
                }
                catch { }
            }

            _job.Dispose();
            if (!Process.HasExited)
            {
                try { Process.Kill(); } catch { }
            }
        }

        public void Dispose()
        {
            Stop();
            Process.Dispose();
        }

        private static string Quote(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }
    }

    private static class RuntimePayload
    {
        private const string ResourceName = "CloudVRLink.Payload.zip";
        private const string RuntimeVersion = "0.12.2-node26.7.0-holesail2.4.1-x64";

        internal static string Prepare(string role)
        {
            string baseDirectory = role == "gfn"
                ? Path.GetTempPath()
                : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (String.IsNullOrWhiteSpace(baseDirectory))
                baseDirectory = Path.GetTempPath();

            string parent = Path.Combine(baseDirectory, "CloudVRLink");
            string runtime = Path.Combine(parent, "runtime-" + RuntimeVersion);
            Directory.CreateDirectory(parent);

            using (Mutex mutex = new Mutex(false, "Local\\CloudVRLink.Runtime." + RuntimeVersion.Replace('.', '_')))
            {
                bool owns = false;
                try
                {
                    try { owns = mutex.WaitOne(TimeSpan.FromMinutes(5)); }
                    catch (AbandonedMutexException) { owns = true; }
                    if (!owns) throw new TimeoutException("Timed out while preparing the embedded runtime.");

                    if (IsComplete(runtime))
                        return runtime;

                    string temporary = runtime + ".extracting-" + Process.GetCurrentProcess().Id;
                    DeleteDirectory(temporary);
                    Directory.CreateDirectory(temporary);

                    try
                    {
                        Extract(temporary);
                        File.WriteAllText(Path.Combine(temporary, ".complete"), RuntimeVersion, new UTF8Encoding(false));
                        if (!IsComplete(temporary))
                            throw new InvalidDataException("The embedded runtime did not extract completely.");

                        DeleteDirectory(runtime);
                        Directory.Move(temporary, runtime);
                    }
                    catch
                    {
                        DeleteDirectory(temporary);
                        throw;
                    }

                    return runtime;
                }
                finally
                {
                    if (owns) mutex.ReleaseMutex();
                }
            }
        }

        private static bool IsComplete(string directory)
        {
            return File.Exists(Path.Combine(directory, ".complete")) &&
                   File.Exists(Path.Combine(directory, "node.exe")) &&
                   File.Exists(Path.Combine(directory, "bridge.js")) &&
                   File.Exists(Path.Combine(directory, "holesail-worker.js")) &&
                   File.Exists(Path.Combine(directory, "node_modules", "holesail", "package.json"));
        }

        private static void Extract(string destination)
        {
            Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream(ResourceName);
            if (resource == null)
                throw new InvalidDataException("The embedded runtime resource is missing.");

            using (resource)
            using (ZipArchive archive = new ZipArchive(resource, ZipArchiveMode.Read, false))
            {
                string root = Path.GetFullPath(destination).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar).TrimStart(Path.DirectorySeparatorChar);
                    if (relative.Length == 0) continue;
                    string output = Path.GetFullPath(Path.Combine(destination, relative));
                    if (!output.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("The embedded runtime contains an invalid path.");

                    if (String.IsNullOrEmpty(entry.Name))
                    {
                        Directory.CreateDirectory(output);
                        continue;
                    }

                    string folder = Path.GetDirectoryName(output);
                    if (!String.IsNullOrEmpty(folder)) Directory.CreateDirectory(folder);
                    using (Stream input = entry.Open())
                    using (FileStream file = new FileStream(output, FileMode.Create, FileAccess.Write, FileShare.None))
                        input.CopyTo(file);
                }
            }
        }

        private static void DeleteDirectory(string directory)
        {
            if (!Directory.Exists(directory)) return;
            string full = Path.GetFullPath(directory);
            if (full.IndexOf("CloudVRLink", StringComparison.OrdinalIgnoreCase) < 0 ||
                full.IndexOf("runtime-", StringComparison.OrdinalIgnoreCase) < 0)
                throw new IOException("Refusing to remove an unexpected runtime directory.");
            Directory.Delete(full, true);
        }
    }

    private sealed class JobObject : IDisposable
    {
        private IntPtr _handle;

        internal JobObject()
        {
            _handle = CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero)
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x00002000;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr pointer = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, pointer, false);
                if (!SetInformationJobObject(_handle, 9, pointer, (uint)length))
                    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            finally
            {
                Marshal.FreeHGlobal(pointer);
            }
        }

        internal void Assign(Process process)
        {
            if (!AssignProcessToJobObject(_handle, process.Handle))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }

        public void Dispose()
        {
            if (_handle == IntPtr.Zero) return;
            CloseHandle(_handle);
            _handle = IntPtr.Zero;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            internal long PerProcessUserTimeLimit;
            internal long PerJobUserTimeLimit;
            internal uint LimitFlags;
            internal UIntPtr MinimumWorkingSetSize;
            internal UIntPtr MaximumWorkingSetSize;
            internal uint ActiveProcessLimit;
            internal UIntPtr Affinity;
            internal uint PriorityClass;
            internal uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            internal ulong ReadOperationCount;
            internal ulong WriteOperationCount;
            internal ulong OtherOperationCount;
            internal ulong ReadTransferCount;
            internal ulong WriteTransferCount;
            internal ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            internal JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            internal IO_COUNTERS IoInfo;
            internal UIntPtr ProcessMemoryLimit;
            internal UIntPtr JobMemoryLimit;
            internal UIntPtr PeakProcessMemoryUsed;
            internal UIntPtr PeakJobMemoryUsed;
        }
    }
}
