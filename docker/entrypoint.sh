#!/bin/sh
set -eu

node -e "const fs=require('fs'); const path=require('path'); const home=process.env.HOME; const dir=path.join(home, 'zylos', 'components', 'lark'); const file=path.join(dir, 'config.json'); fs.mkdirSync(path.join(dir, 'logs'), {recursive:true}); fs.mkdirSync(path.join(dir, 'media'), {recursive:true}); let config={}; try { config=JSON.parse(fs.readFileSync(file, 'utf8')); } catch {} if (config.enabled === undefined) config.enabled=true; config.transport=process.env.LARK_TRANSPORT || config.transport || 'websocket'; config.webhook_port=Number(process.env.LARK_WEBHOOK_PORT || config.webhook_port || 3457); if (!config.message) config.message={}; if (config.message.useMarkdownCard === undefined) config.message.useMarkdownCard=true; fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');"

exec "$@"
