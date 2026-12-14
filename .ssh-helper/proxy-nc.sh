#!/bin/bash
# SSH over HTTP CONNECT proxy（等价 corkscrew）
exec nc -X connect -x 10.2.12.110:10809 "$1" "$2"
