# Tracking pixel relay (Netlify)

Serves `/o.gif?px=<id>` as a real 1x1 GIF and passes the open to the gateway. Everything else is a 404.

Why Netlify and not the Cloudflare worker: `moveinsync.com`'s DNS is on Route 53, and a Cloudflare Worker needs the
domain's DNS on Cloudflare. Netlify only needs one CNAME from outside DNS, then issues the HTTPS certificate itself.

Deploy: `cd tracking-relay && npx netlify-cli deploy --prod --dir public`
Check:  `curl -sI "https://<host>/o.gif?px=00000000000000000000000000000000"` -> 200, `content-type: image/gif`
Point the tool at it: `TRACKING_PIXEL_BASE = 'https://links.moveinsync.com/o.gif'` in `shared/Config.gs`, then redeploy.

Moving later (for example to the company's AWS): deploy the same function there, make sure its certificate for
`links.moveinsync.com` is ready, then ask IT to change the one CNAME value. Mail already sent keeps working because it
uses the `links.moveinsync.com` name.
