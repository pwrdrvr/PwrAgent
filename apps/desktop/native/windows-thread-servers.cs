using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// Lists the TCP listeners that loopback reaches, and for each process behind
// one the start time and the environment variables the caller names. Nothing
// else of an environment leaves this process: it holds secrets.
public static partial class PwrAgentWindowsJobRunner
{
    private const int AF_INET = 2;
    private const int AF_INET6 = 23;
    private const int TCP_TABLE_OWNER_PID_LISTENER = 3;
    private const uint ERROR_INSUFFICIENT_BUFFER = 122;
    private const uint ERROR_ACCESS_DENIED = 5;
    private const uint ERROR_INVALID_PARAMETER = 87;
    private const uint PROCESS_TERMINATE = 0x0001;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint PROCESS_VM_READ = 0x0010;
    private const uint PROCESS_QUERY_INFORMATION = 0x0400;
    private const uint STILL_ACTIVE = 259;
    private const uint TH32CS_SNAPPROCESS = 0x2;
    private const uint MEM_COMMIT = 0x1000;
    // Fixed in 64-bit Windows since Vista: PEB.ProcessParameters, and
    // RTL_USER_PROCESS_PARAMETERS.Environment. A wrong value names no thread.
    private const int PEB_PROCESS_PARAMETERS = 0x20;
    private const int PARAMETERS_ENVIRONMENT = 0x80;
    private const int MAX_ENVIRONMENT_BYTES = 1024 * 1024;

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public IntPtr BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORY_BASIC_INFORMATION
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public uint PartitionId;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW", SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW", SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("iphlpapi.dll")]
    private static extern uint GetExtendedTcpTable(
        IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(
        IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(
        IntPtr process, uint flags, StringBuilder name, ref uint size);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(
        IntPtr process, int informationClass, ref PROCESS_BASIC_INFORMATION information, int size, out int read);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(
        IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr VirtualQueryEx(
        IntPtr process, IntPtr address, out MEMORY_BASIC_INFORMATION information, IntPtr size);

    private static byte[] ReadMemory(IntPtr process, IntPtr address, int size)
    {
        byte[] buffer = new byte[size];
        IntPtr read;
        return ReadProcessMemory(process, address, buffer, new IntPtr(size), out read) && read.ToInt64() == size
            ? buffer : null;
    }

    private static IntPtr ReadPointer(IntPtr process, IntPtr address)
    {
        byte[] value = address == IntPtr.Zero ? null : ReadMemory(process, address, 8);
        return value == null ? IntPtr.Zero : new IntPtr(BitConverter.ToInt64(value, 0));
    }

    /// The environment block: UTF-16 `NAME=value` strings, ended by an empty one.
    private static string ReadEnvironment(IntPtr process)
    {
        if (IntPtr.Size != 8) return "";
        PROCESS_BASIC_INFORMATION basic = new PROCESS_BASIC_INFORMATION();
        int read;
        if (NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out read) != 0
            || basic.PebBaseAddress == IntPtr.Zero) return "";
        IntPtr parameters = ReadPointer(process, IntPtr.Add(basic.PebBaseAddress, PEB_PROCESS_PARAMETERS));
        if (parameters == IntPtr.Zero) return "";
        IntPtr environment = ReadPointer(process, IntPtr.Add(parameters, PARAMETERS_ENVIRONMENT));
        if (environment == IntPtr.Zero) return "";
        MEMORY_BASIC_INFORMATION region;
        if (VirtualQueryEx(process, environment, out region, new IntPtr(Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION)))) == IntPtr.Zero
            || region.State != MEM_COMMIT) return "";
        long left = region.BaseAddress.ToInt64() + region.RegionSize.ToInt64() - environment.ToInt64();
        int limit = (int)Math.Min(left, MAX_ENVIRONMENT_BYTES) & ~1;
        // The heap around it can be far larger than the block, so read only as far as needed.
        for (int size = Math.Min(limit, 32 * 1024); size > 0; size = Math.Min(limit, size * 4))
        {
            byte[] block = ReadMemory(process, environment, size);
            if (block == null) return "";
            string text = Encoding.Unicode.GetString(block);
            int end = text.IndexOf("\0\0", StringComparison.Ordinal);
            if (end >= 0) return text.Substring(0, end);
            if (size == limit) return "";
        }
        return "";
    }

    private static void AddListeners(int family, StringBuilder output, HashSet<uint> processes)
    {
        bool v6 = family == AF_INET6;
        int row = v6 ? 56 : 24, portAt = v6 ? 20 : 8, processAt = v6 ? 52 : 20;
        int size = 0;
        IntPtr table = IntPtr.Zero;
        try
        {
            uint result = GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
            // The table can grow between the two calls.
            for (int attempt = 0; result == ERROR_INSUFFICIENT_BUFFER && attempt < 5; attempt++)
            {
                if (table != IntPtr.Zero) Marshal.FreeHGlobal(table);
                size += 4096;
                table = Marshal.AllocHGlobal(size);
                result = GetExtendedTcpTable(table, ref size, false, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
            }
            if (result != 0) throw new InvalidOperationException("GetExtendedTcpTable failed: " + result);
            int count = table == IntPtr.Zero ? 0 : Marshal.ReadInt32(table);
            for (int index = 0; index < count; index++)
            {
                int at = 4 + index * row;
                byte[] address = new byte[v6 ? 16 : 4];
                Marshal.Copy(IntPtr.Add(table, at + (v6 ? 0 : 4)), address, 0, address.Length);
                bool any = true, loopback = v6 ? address[15] == 1 : address[0] == 127 && address[3] == 1;
                for (int i = 0; i < address.Length; i++)
                {
                    if (address[i] != 0) any = false;
                    if (address[i] != 0 && i > 0 && i < address.Length - 1) loopback = false;
                    if (v6 && i == 0 && address[i] != 0) loopback = false;
                }
                if (!any && !loopback) continue;
                int port = Marshal.ReadByte(table, at + portAt) * 256 + Marshal.ReadByte(table, at + portAt + 1);
                uint process = (uint)Marshal.ReadInt32(table, at + processAt);
                output.Append("L\t").Append(process).Append('\t').Append(port).Append('\n');
                processes.Add(process);
            }
        }
        finally
        {
            if (table != IntPtr.Zero) Marshal.FreeHGlobal(table);
        }
    }

    private static bool TimeStarted(IntPtr process, out long started)
    {
        long exited, kernel, user;
        return GetProcessTimes(process, out started, out exited, out kernel, out user);
    }

    private static List<uint> ProcessIdsStartedBy(ICollection<uint> parents)
    {
        List<uint> found = new List<uint>();
        IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            PROCESSENTRY32 entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            for (bool more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry))
            {
                if (parents.Contains(entry.th32ParentProcessID)) found.Add(entry.th32ProcessID);
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }
        return found;
    }

    /// `--end-process PID STARTED`: ends that process and what it started, and
    /// never another process that has one of their IDs now. Windows keeps an ID
    /// while a handle to its process is open, so each stays open to the end.
    ///
    /// A server ended this way cannot end its own children. One of them can hold
    /// the port open, as with `uvicorn --reload`.
    private static int EndProcess(string[] arguments)
    {
        const uint ACCESS = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
        uint id = UInt32.Parse(arguments[1], CultureInfo.InvariantCulture);
        long expected = Int64.Parse(arguments[2], CultureInfo.InvariantCulture);
        Dictionary<uint, long> ended = new Dictionary<uint, long>();
        List<IntPtr> handles = new List<IntPtr>();
        try
        {
            IntPtr server = OpenProcess(ACCESS, false, id);
            if (server == IntPtr.Zero)
            {
                int denied = Marshal.GetLastWin32Error();
                if (denied == ERROR_INVALID_PARAMETER) return 0; // It has exited.
                throw new Win32Exception(denied);
            }
            handles.Add(server);
            long started;
            if (!TimeStarted(server, out started)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (started != expected) return 0;
            if (!TerminateProcess(server, 1))
            {
                int error = Marshal.GetLastWin32Error();
                // One that has exited refuses it too. Its children may still run.
                uint code;
                if (error != ERROR_ACCESS_DENIED || !GetExitCodeProcess(server, out code) || code == STILL_ACTIVE) throw new Win32Exception(error);
            }
            ended.Add(id, started);
            // An ended process starts nothing more, so this looks again until it finds none.
            for (bool more = true; more;)
            {
                more = false;
                foreach (uint child in ProcessIdsStartedBy(ended.Keys))
                {
                    if (ended.ContainsKey(child)) continue;
                    IntPtr process = OpenProcess(ACCESS, false, child);
                    if (process == IntPtr.Zero) continue;
                    handles.Add(process);
                    PROCESS_BASIC_INFORMATION basic = new PROCESS_BASIC_INFORMATION();
                    int read;
                    long parentStarted;
                    // The ID can have changed hands since the snapshot, or name a parent from before this server.
                    if (NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out read) != 0
                        || !ended.TryGetValue((uint)basic.InheritedFromUniqueProcessId.ToInt64(), out parentStarted)
                        || !TimeStarted(process, out started) || started < parentStarted) continue;
                    TerminateProcess(process, 1);
                    ended.Add(child, started);
                    more = true;
                }
            }
            return 0;
        }
        finally
        {
            foreach (IntPtr handle in handles) CloseHandle(handle);
        }
    }

    private static int ListThreadServers(string[] arguments)
    {
        StringBuilder output = new StringBuilder();
        HashSet<uint> processes = new HashSet<uint>();
        AddListeners(AF_INET, output, processes);
        AddListeners(AF_INET6, output, processes);
        foreach (uint id in processes)
        {
            // Another user's process stays closed, so its server names no thread.
            IntPtr process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, id);
            if (process == IntPtr.Zero) continue;
            try
            {
                long created;
                if (!TimeStarted(process, out created)) continue;
                StringBuilder name = new StringBuilder(32768);
                uint length = (uint)name.Capacity;
                string command = QueryFullProcessImageName(process, 0, name, ref length)
                    ? Path.GetFileNameWithoutExtension(name.ToString()) : "";
                output.Append("P\t").Append(id).Append('\t').Append(created).Append('\t').Append(command);
                foreach (string entry in ReadEnvironment(process).Split('\0'))
                {
                    int equals = entry.IndexOf('=', 0);
                    if (equals < 1 || entry.IndexOfAny(new char[] { '\t', '\r', '\n' }) >= 0) continue;
                    string variable = entry.Substring(0, equals);
                    for (int i = 1; i < arguments.Length; i++)
                    {
                        if (String.Equals(variable, arguments[i], StringComparison.OrdinalIgnoreCase))
                        {
                            output.Append('\t').Append(arguments[i]).Append(entry.Substring(equals));
                        }
                    }
                }
                output.Append('\n');
            }
            finally
            {
                CloseHandle(process);
            }
        }
        byte[] bytes = new UTF8Encoding(false).GetBytes(output.ToString());
        using (Stream stream = Console.OpenStandardOutput()) stream.Write(bytes, 0, bytes.Length);
        return 0;
    }
}
