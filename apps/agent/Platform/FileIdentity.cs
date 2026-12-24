using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using FileTime = System.Runtime.InteropServices.ComTypes.FILETIME;

namespace ProjectManagement.Agent.Platform;

public static class FileIdentity
{
    // Query the handle used for the read so renaming/replacing the path cannot redirect it.
    public static string FromHandle(SafeFileHandle handle)
    {
        if (OperatingSystem.IsWindows())
        {
            if (!GetFileInformationByHandle(handle, out var info)) throw new IOException("Cannot identify input.");
            return FormattableString.Invariant($"win-{info.Volume:X8}-{info.IndexHigh:X8}{info.IndexLow:X8}-{info.Creation.dwHighDateTime:X8}{info.Creation.dwLowDateTime:X8}");
        }
        if (OperatingSystem.IsMacOS())
        {
            var list = new AttributeList { Count = 5, Common = 0x2 | 0x200 | 0x02000000 };
            if (fgetattrlist(handle, ref list, out var info, (nuint)Marshal.SizeOf<MacFileInfo>(), 0) != 0 ||
                info.Length != Marshal.SizeOf<MacFileInfo>())
                throw new IOException("Cannot identify input.");
            return FormattableString.Invariant($"mac-{info.Device:X8}-{info.FileId:X16}-{info.Seconds:X16}{info.Nanoseconds:X8}");
        }
        throw new PlatformNotSupportedException();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowsFileInfo
    {
        public uint Attributes;
        public FileTime Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out WindowsFileInfo info);

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeList
    {
        public ushort Count, Reserved;
        public uint Common, Volume, Directory, File, Fork;
    }

    // Darwin packs returned attributes on four-byte boundaries in attribute order.
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct MacFileInfo
    {
        public uint Length, Device;
        public long Seconds, Nanoseconds;
        public ulong FileId;
    }

    [DllImport("libSystem.B.dylib")]
    private static extern int fgetattrlist(SafeFileHandle fd, ref AttributeList attributes, out MacFileInfo buffer,
        nuint size, uint options);
}
