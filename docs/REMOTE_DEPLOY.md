# Remote MCP (Streamable HTTP): деплой

Сервис `src/http.mjs`: stateless Streamable HTTP, без зависимостей. Токен пользователя (`Authorization: Bearer zmcp_...`)
пробрасывается в бэкенд на каждый запрос. Серверных секретов нет.

Адреса: `/mcp` (ядро, 35 инструментов), `/mcp/sites`, `/mcp/shop`, `/mcp/agents`, `/mcp/all`, `GET /healthz`.

ENV: `PORT` (8787), `BACKEND_URL` (http://backend:8080), `PUBLIC_BASE_URL` (https://bots.retensy.com),
`MCP_ALLOWED_ORIGINS` (доп. Origin через запятую), `MCP_MAX_BODY` (1048576), `MCP_RATE_PER_MIN` (300 на токен),
`MCP_CALL_TIMEOUT_MS` (200000).

## docker-compose

```yaml
  mcp-remote:
    build: ./retensy-mcp          # Dockerfile в корне пакета
    restart: unless-stopped
    environment:
      BACKEND_URL: http://backend:8080
      PUBLIC_BASE_URL: https://bots.retensy.com
    expose: ["8787"]
    read_only: true
    cap_drop: [ALL]
    depends_on: [backend]
```

## nginx (внутри server bots.retensy.com)

```nginx
location = /mcp        { proxy_pass http://mcp-remote:8787; include /etc/nginx/mcp-proxy.conf; }
location /mcp/         { proxy_pass http://mcp-remote:8787; include /etc/nginx/mcp-proxy.conf; }
# mcp-proxy.conf:
#   proxy_http_version 1.1;
#   proxy_set_header Host $host;
#   proxy_set_header X-Forwarded-For $remote_addr;
#   proxy_set_header X-Real-IP $remote_addr;   # обязателен: по нему лимит на IP
#   proxy_buffering off;
#   proxy_read_timeout 240s;
#   client_max_body_size 1m;
#   limit_req zone=mcp burst=30 nodelay;   # limit_req_zone $binary_remote_addr zone=mcp:10m rate=20r/s;
```

Окно `/.well-known/oauth-protected-resource/mcp*` и `/.well-known/oauth-authorization-server` обслуживает бэкенд (этап 2).
