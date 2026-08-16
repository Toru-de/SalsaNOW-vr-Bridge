using System;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Threading;

internal static class CloudVRDownloader
{
    private static int _lastPercent = -1;
    private static Exception _downloadError;
    private static readonly ManualResetEvent _done = new ManualResetEvent(false);

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length < 1)
            {
                PrintUsage();
                return 2;
            }

            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;

            string command = args[0].ToLowerInvariant();

            if (command == "download" && args.Length == 3)
            {
                Download(args[1], args[2]);
                return 0;
            }

            if (command == "downloadzip" && args.Length == 3)
            {
                DownloadAndExtractZip(args[1], args[2]);
                return 0;
            }

            PrintUsage();
            return 2;
        }
        catch (Exception ex)
        {
            Console.WriteLine();
            Console.WriteLine("Download error: " + ex.Message);
            return 1;
        }
    }

    private static void PrintUsage()
    {
        Console.WriteLine("CloudVRDownloader");
        Console.WriteLine("  download <url> <file>");
        Console.WriteLine("  downloadzip <url> <destination-folder>");
    }

    private static WebClient CreateClient()
    {
        var client = new WebClient();
        client.Headers[HttpRequestHeader.UserAgent] = "CloudVR-Link/1.0";
        client.Headers[HttpRequestHeader.CacheControl] = "no-cache";
        client.Headers[HttpRequestHeader.Pragma] = "no-cache";

        client.DownloadProgressChanged += delegate(object sender, DownloadProgressChangedEventArgs e)
        {
            if (e.ProgressPercentage != _lastPercent)
            {
                _lastPercent = e.ProgressPercentage;
                Console.Write("\rDownloading: {0,3}%  ", e.ProgressPercentage);
            }
        };

        client.DownloadFileCompleted += delegate(object sender, System.ComponentModel.AsyncCompletedEventArgs e)
        {
            _downloadError = e.Error;
            _done.Set();
        };

        return client;
    }

    private static void Download(string url, string outputFile)
    {
        string fullOutput = Path.GetFullPath(outputFile);
        string parent = Path.GetDirectoryName(fullOutput);

        if (!string.IsNullOrEmpty(parent))
            Directory.CreateDirectory(parent);

        if (File.Exists(fullOutput))
            File.Delete(fullOutput);

        _lastPercent = -1;
        _downloadError = null;
        _done.Reset();

        using (var client = CreateClient())
        {
            client.DownloadFileAsync(new Uri(url), fullOutput);
            _done.WaitOne();
        }

        Console.WriteLine();

        if (_downloadError != null)
            throw _downloadError;

        if (!File.Exists(fullOutput) || new FileInfo(fullOutput).Length == 0)
            throw new IOException("Downloaded file is empty or missing.");

        Console.WriteLine("Download complete.");
    }

    private static void DownloadAndExtractZip(string url, string destinationFolder)
    {
        string destination = Path.GetFullPath(destinationFolder);
        Directory.CreateDirectory(destination);

        string tempZip = Path.Combine(
            Path.GetTempPath(),
            "cloudvr_" + Guid.NewGuid().ToString("N") + ".zip"
        );

        try
        {
            Download(url, tempZip);
            Console.WriteLine("Extracting...");
            ZipFile.ExtractToDirectory(tempZip, destination);
            Console.WriteLine("Extraction complete.");
        }
        finally
        {
            try
            {
                if (File.Exists(tempZip))
                    File.Delete(tempZip);
            }
            catch { }
        }
    }
}
