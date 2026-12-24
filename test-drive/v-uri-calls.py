# Minimal debugger: runs a command, reports fatal exceptions with module+offset and the driver's return addresses on the stack.
# usage: python dbg.py <plainheap 0|1> <cmd...>
import ctypes as C, ctypes.wintypes as W, sys, os, subprocess, struct
k=C.WinDLL('kernel32',use_last_error=True); ps=C.WinDLL('psapi')
if sys.argv[1]=='1': os.environ['_NO_DEBUG_HEAP']='1'
class SI(C.Structure): _fields_=[('cb',W.DWORD),('r',W.LPWSTR),('d',W.LPWSTR),('t',W.LPWSTR)]+[(n,W.DWORD) for n in 'abcdefgh']+[('sw',W.WORD),('cr',W.WORD),('lr',C.c_void_p),('i',W.HANDLE),('o',W.HANDLE),('e',W.HANDLE)]
class PI(C.Structure): _fields_=[('hp',W.HANDLE),('ht',W.HANDLE),('pid',W.DWORD),('tid',W.DWORD)]
class ER(C.Structure): _fields_=[('code',W.DWORD),('flags',W.DWORD),('rec',C.c_void_p),('addr',C.c_void_p),('n',W.DWORD),('info',C.c_ulonglong*15)]
class U(C.Union): _fields_=[('er',ER),('raw',C.c_ubyte*160)]
class DE(C.Structure): _fields_=[('ev',W.DWORD),('pid',W.DWORD),('tid',W.DWORD),('u',U)]
for f,a in dict(ReadProcessMemory=[W.HANDLE,C.c_void_p,C.c_void_p,C.c_size_t,C.c_void_p],OpenThread=[W.DWORD,W.BOOL,W.DWORD],GetThreadContext=[W.HANDLE,C.c_void_p],WaitForDebugEvent=[C.c_void_p,W.DWORD],CloseHandle=[W.HANDLE]).items(): getattr(k,f).argtypes=a
k.OpenThread.restype=W.HANDLE
ps.EnumProcessModulesEx.argtypes=[W.HANDLE,C.c_void_p,W.DWORD,C.c_void_p,W.DWORD]; ps.GetModuleFileNameExW.argtypes=[W.HANDLE,C.c_void_p,W.LPWSTR,W.DWORD]; ps.GetModuleInformation.argtypes=[W.HANDLE,C.c_void_p,C.c_void_p,W.DWORD]
class MI(C.Structure): _fields_=[('base',C.c_void_p),('size',W.DWORD),('ep',C.c_void_p)]
si=SI(); si.cb=C.sizeof(si); pi=PI()
cmd=C.create_unicode_buffer(subprocess.list2cmdline(sys.argv[2:]))
if not k.CreateProcessW(None,cmd,None,None,False,2,None,None,C.byref(si),C.byref(pi)): sys.exit('create failed %d'%C.get_last_error())
def mods():
    a=(C.c_void_p*1024)(); n=W.DWORD(); ps.EnumProcessModulesEx(pi.hp,a,C.sizeof(a),C.byref(n),3); out=[]
    for h in a[:n.value//8]:
        b=C.create_unicode_buffer(300); ps.GetModuleFileNameExW(pi.hp,h,b,300); m=MI(); ps.GetModuleInformation(pi.hp,h,C.byref(m),C.sizeof(m)); out.append((m.base,m.size,os.path.basename(b.value)))
    return out
def where(ms,a):
    for b,s,n in ms:
        if b<=a<b+s: return '%s+0x%x'%(n,a-b)
    return '0x%x'%a
def report(d,first):
    ms=mods(); e=d.u.er; print('EXCEPTION code=%08x first=%d at %s info=%s'%(e.code,first,where(ms,e.addr or 0),[hex(x) for x in e.info[:min(e.n,3)]]),flush=True)
    raw=C.create_string_buffer(1232+16); p=(C.addressof(raw)+15)&~15; C.cast(p+48,C.POINTER(C.c_uint32))[0]=0x10000F
    t=k.OpenThread(0x1FFFFF,False,d.tid); k.GetThreadContext(t,p); regs=struct.unpack('<17Q',C.string_at(p+120,136)); rsp=regs[4]; k.CloseHandle(t)
    print(' regs '+' '.join('%s=%x'%z for z in zip('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15 rip'.split(),regs)))
    buf=C.create_string_buffer(24576); n=C.c_size_t(); 
    for size in (24576,8192,4096,1024):
        if k.ReadProcessMemory(pi.hp,rsp,buf,size,C.byref(n)): break
    out=[]
    for i in range(0,n.value-7,8):
        a=struct.unpack_from('<Q',buf,i)[0]; w=where(ms,a)
        if 'doltlite' in w or 'ntdll' in w: out.append(w)
    print(' stack '+' '.join(out[:45]),flush=True)
k.WriteProcessMemory.argtypes=[W.HANDLE,C.c_void_p,C.c_void_p,C.c_size_t,C.c_void_p]; k.SetThreadContext.argtypes=[W.HANDLE,C.c_void_p]; k.VirtualProtectEx.argtypes=[W.HANDLE,C.c_void_p,C.c_size_t,W.DWORD,C.c_void_p]
import re
RVA=0xee170; base=None; seen={}
def rd(a,n):
    b=C.create_string_buffer(n); k.ReadProcessMemory(pi.hp,a,b,n,None); return b.raw
def arm():
    global base
    for b,s_,n in mods():
        if n.lower()=='doltlite.node':
            base=b; assert rd(b+RVA,5)==bytes.fromhex('48895c2418'), rd(b+RVA,16).hex(); o=W.DWORD(); k.VirtualProtectEx(pi.hp,b+RVA,1,0x40,C.byref(o)); k.WriteProcessMemory(pi.hp,b+RVA,b'\xcc',1,None)
def hit(d):
    raw=C.create_string_buffer(1248); p=(C.addressof(raw)+15)&~15; C.cast(p+48,C.POINTER(C.c_uint32))[0]=0x10000F
    t=k.OpenThread(0x1FFFFF,False,d.tid); k.GetThreadContext(t,p); r=struct.unpack('<17Q',C.string_at(p+120,136)); rcx,rdx,rbx,rsp=r[1],r[2],r[3],r[4]
    k.WriteProcessMemory(pi.hp,rsp+0x18,struct.pack('<Q',rbx),8,None); C.memmove(p+120+128,struct.pack('<Q',base+RVA+5),8); k.SetThreadContext(t,p); k.CloseHandle(t)
    ret=struct.unpack('<Q',rd(rsp,8))[0]-base
    name=rd(rcx,120).split(b'\0')[0].decode('latin1') if rcx else ''; par=rd(rdx,30).split(b'\0')[0].decode('latin1') if rdx else ''
    safe = rcx and rd(rcx-4,4)==b'\0\0\0\0'
    key=(re.sub(r'ws-[a-z]+-\d+','ws',name.replace('\\','/').split('/')[-1]),par,'safe' if safe else 'UNSAFE',hex(ret)); seen[key]=seen.get(key,0)+1
d=DE(); bps=0; fatal=0
while True:
    if not k.WaitForDebugEvent(C.byref(d),0xFFFFFFFF): sys.exit('wait failed')
    st=0x10002
    if d.ev==1:
        e=d.u.er; first=C.cast(C.addressof(d.u)+152,C.POINTER(W.DWORD))[0]
        if e.code==0x80000003 and base and e.addr==base+RVA: hit(d)
        elif e.code==0x80000003:
            bps+=1; st=0x10002
            if bps>1 and fatal<3: report(d,first); fatal+=1
        else:
            st=0x80010001
            if e.code in (0xC0000005,0xC0000374,0xC0000409,0xC00000FD,0xC000001D) and fatal<4: report(d,first); fatal+=1
    elif d.ev==6 and base is None: arm()
    elif d.ev==5:
        code=C.cast(C.addressof(d.u),C.POINTER(W.DWORD))[0]
        if d.pid==pi.pid: k.ContinueDebugEvent(d.pid,d.tid,0x10002); [print(v,*q) for q,v in sorted(seen.items(),key=str)]; print('EXIT %08x'%code); sys.exit(0)
    k.ContinueDebugEvent(d.pid,d.tid,st)
