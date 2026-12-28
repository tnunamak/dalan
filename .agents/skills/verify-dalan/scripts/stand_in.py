"""What the journeys need around the real command: a terminal, a bridge that is slow or in a rare situation, and an agent's side of MCP."""
import http.client
import http.server
import json
import os
import pty
import select
import socket
import socketserver
import subprocess
import threading
import time


def terminal(args,env,cwd,timeout=60):
    """Run a command on a terminal, where Dalan prints for a person; return its exit code and what stood on the screen."""
    ours,its=pty.openpty()
    p=subprocess.Popen(args,env={**env,"TERM":"dumb"},cwd=cwd,stdin=its,stdout=its,stderr=its,start_new_session=True);os.close(its)
    seen=b"";end=time.monotonic()+timeout
    while time.monotonic()<end:
        if select.select([ours],[],[],.2)[0]:
            try:part=os.read(ours,65536)
            except OSError:break
            if not part:break
            seen+=part
        elif p.poll() is not None:break
    os.close(ours)
    try:code=p.wait(timeout=5)
    except subprocess.TimeoutExpired:p.kill();code=p.wait()
    return code,seen.decode(errors="replace").replace("\r","")


class Local(http.client.HTTPConnection):
    def __init__(self,path):super().__init__("localhost",timeout=60);self.path=path
    def connect(self):self.sock=socket.socket(socket.AF_UNIX);self.sock.connect(self.path)


class Bridge:
    """A second home whose socket passes every call to the real bridge and hands back its real answer, changed by `change` or late by `delay`."""
    def __init__(self,home,real_home):
        real=real_home/".local/share/dalan";near=home/".local/share/dalan";near.mkdir(parents=True)
        for item in real_home.iterdir():
            if item.name!=".local":(home/item.name).symlink_to(item)
        for item in real.iterdir():
            if item.name!="admin.sock":(near/item.name).symlink_to(item)
        self.home=home;self.change=lambda path,answer:None;self.delay=0;self.asked=[]
        outer=self
        class Pass(http.server.BaseHTTPRequestHandler):
            protocol_version="HTTP/1.1"
            def address_string(self):return "local"
            def log_message(self,*a):pass
            def both(self):
                size=int(self.headers.get("content-length") or 0);body=self.rfile.read(size) if size else None
                path=self.path.split("?")[0];outer.asked.append(path);time.sleep(outer.delay)
                up=Local(str(real/"admin.sock"))
                try:
                    up.request(self.command,self.path,body,{k:v for k,v in self.headers.items() if k.lower()!="connection"})
                    answer=up.getresponse();data=answer.read()
                    try:
                        value=json.loads(data);outer.change(path,value);data=json.dumps(value).encode()
                    except ValueError:pass
                    self.send_response(answer.status)
                    for k,v in answer.getheaders():
                        if k.lower() not in ("content-length","transfer-encoding","connection"):self.send_header(k,v)
                    self.send_header("content-length",str(len(data)));self.end_headers();self.wfile.write(data)
                except OSError:self.close_connection=True  # the command stopped waiting
                finally:up.close()
            do_GET=do_POST=do_PUT=do_DELETE=both
        class Server(socketserver.ThreadingUnixStreamServer):
            daemon_threads=True
            def handle_error(self,*a):pass
        self.server=Server(str(near/"admin.sock"),Pass)
        threading.Thread(target=self.server.serve_forever,daemon=True).start()

    def close(self):self.server.shutdown();self.server.server_close()


class Agent:
    """An agent's side of `dalan mcp`: one request a line, one answer a line."""
    def __init__(self,process):
        self.p=process;self.n=0
        self.ask("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-fixture","version":"1"}})
        self.send({"jsonrpc":"2.0","method":"notifications/initialized"})

    def send(self,message):self.p.stdin.write((json.dumps(message)+"\n").encode());self.p.stdin.flush()

    def ask(self,method,params,timeout=100):
        self.n+=1;self.send({"jsonrpc":"2.0","id":self.n,"method":method,"params":params});end=time.monotonic()+timeout
        while time.monotonic()<end:
            if not select.select([self.p.stdout],[],[],.5)[0]:continue
            line=self.p.stdout.readline()
            if not line:break
            message=json.loads(line)
            if message.get("id")==self.n:
                if "error" in message:raise ValueError(f"{method}: {message['error'].get('message')}")
                return message["result"]
        raise TimeoutError(f"no answer to {method}")

    def tool(self,name,**arguments):
        """Return whether the tool refused, and all the text the agent reads."""
        r=self.ask("tools/call",{"name":name,"arguments":arguments})
        return bool(r.get("isError")),"\n".join(c.get("text","") for c in r.get("content",[]))
