"""#1808: the launcher that runs INSIDE the seatbelt sandbox, in the process that then becomes the candidate.

It tries one TCP connection to the producer's loopback listener, reports the outcome on a pipe the producer reads, closes that pipe, and only then replaces itself with
the candidate (exec, same process id). The candidate never holds the pipe, so it cannot forge the report, and the connection attempt was made by the very process
that became the candidate, under the profile that restricts it. Importing this file runs nothing.

argv: <report fd> <port> <candidate argv...>. The report is one JSON line: {"pid": <this pid>, "errno": <name or "connected">}.
"""
import errno
import json
import os
import socket
import sys


def attempt(port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(2)
    try:
        sock.connect(('127.0.0.1', port))
        return 'connected'
    except OSError as error:
        return errno.errorcode.get(error.errno, 'other') if error.errno else 'timeout'
    finally:
        sock.close()


def main():
    fd, port, argv = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    outcome = attempt(port)
    os.write(fd, (json.dumps({'pid': os.getpid(), 'errno': outcome}) + '\n').encode())
    os.close(fd)
    os.execv(argv[0], argv)


if __name__ == '__main__':
    main()
