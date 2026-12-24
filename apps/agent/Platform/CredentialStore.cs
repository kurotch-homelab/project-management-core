using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

// Generic credentials scoped to this application and the current OS user.
public abstract class CredentialStore : IDeviceCredentialStore
{
    protected const string Service = "ProjectManagement.Agent";
    public static CredentialStore Create() => OperatingSystem.IsWindows() ? new WindowsStore() :
        OperatingSystem.IsMacOS() ? new MacStore() : throw new PlatformNotSupportedException();

    protected abstract byte[]? Read(string account);
    protected abstract void Write(string account, byte[] data);
    protected abstract void Delete(string account);

    // Keychain access can wait for a user prompt. Keep native calls off the UI dispatcher.
    public ValueTask<string?> ReadAsync(string account, CancellationToken token) => new(Task.Run<string?>(() =>
    {
        var bytes = Read(account);
        if (bytes == null) return null;
        try { return Encoding.UTF8.GetString(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }, token));

    public ValueTask SaveAsync(string account, string credential, CancellationToken token) => new(Task.Run(() =>
    {
        var bytes = Encoding.UTF8.GetBytes(credential);
        try { Write(account, bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }, token));

    public ValueTask DeleteAsync(string account, CancellationToken token) => new(Task.Run(() => Delete(account), token));

    protected static byte[] Copy(IntPtr data, int length)
    {
        var bytes = new byte[length];
        Marshal.Copy(data, bytes, 0, length);
        return bytes;
    }

    protected static IOException Unavailable() => new("OS credential storage is unavailable.");

    private sealed class WindowsStore : CredentialStore
    {
        private const int NotFound = 1168;
        private const int Generic = 1;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Credential
        {
            public int Flags, Type;
            public string Target;
            public IntPtr Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public int Size;
            public IntPtr Blob;
            public int Persist, AttributeCount;
            public IntPtr Attributes, Alias, User;
        }

        [DllImport("Advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredReadW(string target, int type, int flags, out IntPtr result);
        [DllImport("Advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredWriteW(ref Credential value, int flags);
        [DllImport("Advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredDeleteW(string target, int type, int flags);
        [DllImport("Advapi32")]
        private static extern void CredFree(IntPtr pointer);

        protected override byte[]? Read(string account)
        {
            if (!CredReadW(Service + "/" + account, Generic, 0, out var ptr))
                return Marshal.GetLastPInvokeError() == NotFound ? null : throw Unavailable();
            try
            {
                var value = Marshal.PtrToStructure<Credential>(ptr);
                return Copy(value.Blob, value.Size);
            }
            finally { CredFree(ptr); }
        }

        protected override void Write(string account, byte[] data)
        {
            var pin = GCHandle.Alloc(data, GCHandleType.Pinned);
            try
            {
                var value = new Credential { Target = Service + "/" + account, Type = Generic,
                    Persist = 2, Size = data.Length, Blob = pin.AddrOfPinnedObject() };
                if (!CredWriteW(ref value, 0)) throw Unavailable();
            }
            finally { pin.Free(); }
        }

        protected override void Delete(string account)
        {
            if (!CredDeleteW(Service + "/" + account, Generic, 0) && Marshal.GetLastPInvokeError() != NotFound)
                throw Unavailable();
        }
    }

    private sealed class MacStore : CredentialStore
    {
        private const string Security = "/System/Library/Frameworks/Security.framework/Security";
        private const int NotFound = -25300;

        [DllImport(Security)]
        private static extern int SecKeychainFindGenericPassword(IntPtr list, int serviceLength, byte[] service,
            int accountLength, byte[] account, out int length, out IntPtr data, out IntPtr item);
        [DllImport(Security)]
        private static extern int SecKeychainAddGenericPassword(IntPtr chain, int serviceLength, byte[] service,
            int accountLength, byte[] account, int length, byte[] data, IntPtr item);
        [DllImport(Security)]
        private static extern int SecKeychainItemModifyAttributesAndData(IntPtr item, IntPtr attributes, int length, byte[] data);
        [DllImport(Security)]
        private static extern int SecKeychainItemDelete(IntPtr item);
        [DllImport(Security)]
        private static extern int SecKeychainItemFreeContent(IntPtr attributes, IntPtr data);
        [DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")]
        private static extern void CFRelease(IntPtr item);

        private static readonly byte[] ServiceBytes = Encoding.UTF8.GetBytes(Service);

        private static int Find(byte[] account, out int length, out IntPtr data, out IntPtr item) =>
            SecKeychainFindGenericPassword(IntPtr.Zero, ServiceBytes.Length, ServiceBytes,
                account.Length, account, out length, out data, out item);

        protected override byte[]? Read(string account)
        {
            var status = Find(Encoding.UTF8.GetBytes(account), out int length, out var data, out var item);
            if (status == NotFound) return null;
            if (status != 0) throw Unavailable();
            try { return Copy(data, length); }
            finally { SecKeychainItemFreeContent(IntPtr.Zero, data); CFRelease(item); }
        }

        protected override void Write(string account, byte[] bytes)
        {
            var name = Encoding.UTF8.GetBytes(account);
            var status = Find(name, out _, out var old, out var item);
            if (status == NotFound)
                status = SecKeychainAddGenericPassword(IntPtr.Zero, ServiceBytes.Length, ServiceBytes,
                    name.Length, name, bytes.Length, bytes, IntPtr.Zero);
            else if (status == 0)
            {
                SecKeychainItemFreeContent(IntPtr.Zero, old);
                try { status = SecKeychainItemModifyAttributesAndData(item, IntPtr.Zero, bytes.Length, bytes); }
                finally { CFRelease(item); }
            }
            if (status != 0) throw Unavailable();
        }

        protected override void Delete(string account)
        {
            var status = Find(Encoding.UTF8.GetBytes(account), out _, out var old, out var item);
            if (status == NotFound) return;
            if (status != 0) throw Unavailable();
            SecKeychainItemFreeContent(IntPtr.Zero, old);
            try { if (SecKeychainItemDelete(item) != 0) throw Unavailable(); }
            finally { CFRelease(item); }
        }
    }
}
