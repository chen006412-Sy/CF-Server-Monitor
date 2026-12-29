#!/usr/bin/env python3
import json,os,subprocess,time,urllib.request
SID="7e58f3ec-e712-4fc1-8135-7935fa01b545";URL="https://monitor.syymon.ccwu.cc/update";SECRET=os.environ["S"]
def read(p,d=0):
 try:return open(p).read().strip()
 except:return d
def cpu_usec():
 for l in open("/sys/fs/cgroup/cpu.stat"):
  if l.startswith("usage_usec"):return int(l.split()[1])
 return 0
def net():
 rx=tx=0
 for l in open("/proc/net/dev").readlines()[2:]:
  n,v=l.split(":");v=v.split()
  if n.strip()!="lo":rx+=int(v[0]);tx+=int(v[8])
 return rx,tx
def disk_used():
 try:return int(subprocess.check_output(["du","-sb","/root","/opt","/home","/usr/local","/var"],stderr=subprocess.DEVNULL).decode().splitlines()[-1].split()[0]) if False else sum(int(x.split()[0]) for x in subprocess.check_output("du -sb /root /opt /home /usr/local /var 2>/dev/null",shell=True).decode().splitlines())
 except:return 0
pu,pt,prx,ptx=cpu_usec(),time.time(),*net()
while True:
 time.sleep(60);now=time.time();u=cpu_usec();rx,tx=net()
 cpu=min(100,max(0,(u-pu)/1e6/(now-pt)/1.75*100));ins=max(0,(rx-prx)/(now-pt));outs=max(0,(tx-ptx)/(now-pt));pu,pt,prx,ptx=u,now,rx,tx
 ram_t=int(read("/sys/fs/cgroup/memory.max",4831838208));ram_u=int(read("/sys/fs/cgroup/memory.current",0));du=disk_used()
 payload={"id":SID,"secret":SECRET,"cpu":cpu,"load_avg":" ".join(read("/proc/loadavg").split()[:3]),"ram_total":ram_t/1048576,"ram_used":ram_u/1048576,"swap_total":0,"swap_used":0,"disk_total":16106127360/1048576,"disk_used":du/1048576,"net_rx":rx,"net_tx":tx,"net_in_speed":ins,"net_out_speed":outs,"processes":len([x for x in os.listdir("/proc") if x.isdigit()]),"tcp_conn":0,"udp_conn":0,"cpu_cores":2,"cpu_info":"Altare container 1.75 vCPU","arch":"amd64","os":"Ubuntu 24.04.5 LTS","kernel_version":read("/proc/sys/kernel/osrelease"),"agent_version":"cgroup-reporter","boot_time":str(int((time.time()-float(read("/proc/uptime").split()[0]))*1000)),"timestamp":int(now*1000)}
 try:urllib.request.urlopen(urllib.request.Request(URL,data=json.dumps({"id":payload["id"],"secret":payload["secret"],"metrics":payload}).encode(),headers={"Content-Type":"application/json","User-Agent":"cf-probe/1.1.6"}),timeout=15).read()
 except Exception as e:print(e,flush=True)
