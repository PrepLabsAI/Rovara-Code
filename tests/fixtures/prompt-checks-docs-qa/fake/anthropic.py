"""A fake Anthropic Messages endpoint for offline demos: it answers from the first help page it is given, in at most the number of sentences the system prompt asks for."""
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])).decode("utf-8"))
        user = body["messages"][-1]["content"]
        page = re.search(r"\[(\w+)\]\n[^\n]*\n\nIn short: ([^\n]*)", user)
        text = f"According to the {page.group(1)} page: {page.group(2)}" if page else "I do not know."
        data = json.dumps({"id": "m1", "type": "message", "role": "assistant", "model": body["model"], "content": [{"type": "text", "text": text}], "stop_reason": "end_turn"}).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def start_in_thread():
    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}"
