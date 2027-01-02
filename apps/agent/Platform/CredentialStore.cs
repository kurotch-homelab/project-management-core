using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using ProjectManagement.Agent.Contracts;

namespace ProjectManagement.Agent.Platform;

// Generic credentials scoped to this application and the current OS user.
public abstract class CredentialStore(string service) : IDeviceCredentialStore
{
    protected string Service { get; } = service;
    public abstract void DeleteAll();
    public static CredentialStore Create() => Create(AgentStorage.Service);
    internal static CredentialStore Create(string service) => OperatingSystem.IsWindows() ? new WindowsStore(service) :
        OperatingSystem.IsMacOS() ? new MacStore(service) : throw new PlatformNotSupportedException();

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

    private sealed class WindowsStore(string name) : CredentialStore(name)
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

        [DllImport("Advapi32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CredEnumerateW(string filter, int flags, out int count, out IntPtr credentials);

        public override void DeleteAll()
        {
            if (!CredEnumerateW(Service + "/*", 0, out int count, out var list))
            {
                if (Marshal.GetLastPInvokeError() == NotFound) return;
                throw Unavailable();
            }
            try
            {
                for (int i = 0; i < count; i++)
                {
                    var record = Marshal.PtrToStructure<Credential>(Marshal.ReadIntPtr(list, i * IntPtr.Size));
                    if (record.Type == Generic && record.Target.StartsWith(Service + "/", StringComparison.OrdinalIgnoreCase))
                        Delete(record.Target[(Service.Length + 1)..]);
                }
            }
            finally { CredFree(list); }
        }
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

    private sealed class MacStore(string name) : CredentialStore(name)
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

        private byte[] ServiceBytes { get; } = Encoding.UTF8.GetBytes(name);

        [StructLayout(LayoutKind.Sequential)]
        struct Attribute { public uint Tag, Length; public nint Data; }
        [StructLayout(LayoutKind.Sequential)]
        struct AttributeList { public uint Count; public nint Attributes; }
        [DllImport(Security)] static extern int SecKeychainSearchCreateFromAttributes(nint chain, uint kind, ref AttributeList attributes, out nint search);
        [DllImport(Security)] static extern int SecKeychainSearchCopyNext(nint search, out nint item);

        public override void DeleteAll()
        {
            var bytes = GCHandle.Alloc(ServiceBytes, GCHandleType.Pinned);
            var attr = Marshal.AllocHGlobal(Marshal.SizeOf<Attribute>());
            try
            {
                // Four-character Security.framework codes 'svce' and 'genp'.
                Marshal.StructureToPtr(new Attribute { Tag = 0x73766365, Length = (uint)ServiceBytes.Length, Data = bytes.AddrOfPinnedObject() }, attr, false);
                var list = new AttributeList { Count = 1, Attributes = attr };
                if (SecKeychainSearchCreateFromAttributes(0, 0x67656e70, ref list, out var search) != 0) throw Unavailable();
                try
                {
                    int status;
                    while ((status = SecKeychainSearchCopyNext(search, out var item)) == 0)
                    {
                        try { if (SecKeychainItemDelete(item) != 0) throw Unavailable(); }
                        finally { CFRelease(item); }
                    }
                    if (status != NotFound) throw Unavailable();
                }
                finally { CFRelease(search); }
            }
            finally { Marshal.FreeHGlobal(attr); bytes.Free(); }
        }
        private int Find(byte[] account, out int length, out IntPtr data, out IntPtr item) =>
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
