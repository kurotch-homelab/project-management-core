using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace ProjectManagement.Agent.Platform;

public static class FileIdentity
{
    // Query the handle used for the read so renaming/replacing the path cannot redirect it.
    public static string FromHandle(SafeFileHandle handle)
    {
        if (OperatingSystem.IsWindows())
        {
            const int fileIdInfo = 18;
            if (!GetFileInformationByHandleEx(handle, fileIdInfo, out var id, (uint)Marshal.SizeOf<WindowsFileId>()))
                throw new IOException("Cannot identify input.");
            return WindowsGeneration(id.Volume, id.Low, id.High, File.GetCreationTimeUtc(handle).ToFileTimeUtc());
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

    internal static string WindowsGeneration(ulong volume, ulong low, ulong high, long creation)
    {
        if (volume == 0 || (low == 0 && high == 0) || (low == ulong.MaxValue && high == ulong.MaxValue) || creation <= 0)
            throw new IOException("Cannot identify input.");
        return FormattableString.Invariant($"win128-{volume:X16}-{high:X16}{low:X16}-{creation:X16}");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowsFileId
    {
        public ulong Volume, Low, High;
    }

    [DllImport("kernel32", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out WindowsFileId info, uint size);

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
