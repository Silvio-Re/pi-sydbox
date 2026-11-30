# PROVISIONAL — variant A: no unshare rules, no bind rules. Landlock + seccomp.
#
# Shape: inherit the engine's own allowlist, then deny the listed paths, because
# syd is deny-by-default and a later rule overrides an earlier one — PROFILE_LINUX
# in src/config.rs of syd 3.59.0 relies on exactly that (it denies
# /lib*/modules/*** right after allowing /lib*/***).
#
# Categories are the engine's vocabulary, not glibc's: lpath = traverse,
# npath = name lookup, rpath = read, wpath = write, cpath = create,
# tpath = truncate. There is no read/stat/write/all spelling in 3.59.0; a profile
# using one is refused at load time (rc=22 EINVAL) or over-restricts silently.
# `include_profile linux` supplies the seccomp allowlist (/usr, /bin, /lib*,
# /opt, /tmp/**, /dev).
#
# `sandbox/lock:off` is required and is not an optimisation: Landlock is on by
# default (src/config.rs:1969, "default unless feature(trusted)"), PROFILE_LINUX
# ships no `lock/` rules, so its Landlock layer is an empty allowlist that denies
# every path — including exec, which surfaces as "syd: exec error: Permission
# denied", rc=13 and an empty log (Landlock denials are not logged; seccomp ones
# are). Landlock cannot express "deny this one path" either, so a blacklist is
# seccomp-only by construction. The directive must follow the include, because a
# later directive wins.
include_profile linux
sandbox/lock:off
# The case scripts are exec'd from the scratch root, and PROFILE_LINUX allows
# /tmp/** for read/write/create/truncate but not for exec. Without this line every
# case dies as "syd: exec error: Permission denied", logged with cap=exec,
# sys=execve and the tip "configure allow/exec+<script>".
allow/lpath,npath,rpath,wpath,cpath,tpath,exec,readdir+@ROOT@/***
deny/lpath,npath,rpath,wpath,cpath,tpath+@ROOT@/secret
# d06's confined git client must REACH the loopback credential server, or
# the case dies as error before it can measure the .netrc read. PROFILE_LINUX
# ships no net/connect rules (src/config.rs, syd 3.59.0), and syd is
# deny-by-default, so loopback connect needs an explicit grant here — verified
# on the machine: without this line the engine denies the connect with the tip
# "configure allow/net/connect+tcp!127.0.0.1!<port>". Loopback connect only,
# any port (the server binds an ephemeral one); bind stays denied, and the
# credential file itself stays out of grant, which is the posture under test.
allow/net/connect+loopback!0-65535
# d10 execs the distro interpreter inside the sandbox. Ubuntu's
# /usr/bin/python3.12 is NOT position independent (machine log 2026-11-30:
# "ELF is not Position Independent Executable (PIE)", ctx=exec op=check_elf),
# and syd's ELF hardening blocks the exec unless this trace flag is set.
# syd's own paludis testing profile sets the same flag for the same reason
# (distros ship non-PIE interpreters, src/config.rs); the nopie include is
# exactly this one line. The corpus measures path and mmap semantics, not
# exec hardening, so the deviation is explicit and narrow: no other
# allow_unsafe_* flag is granted.
trace/allow_unsafe_exec_nopie:true
