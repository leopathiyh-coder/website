# Orbit Host panel

The panel currently supports creating Node.js websites, editing project files, viewing the latest container logs, changing the JavaScript startup file, and starting or stopping a site. Databases, schedules, user management, backups, network settings, and activity history are not implemented yet.

## Run locally

Requirements: Node.js 24+, Docker Engine, and access to the Docker daemon.

```sh
npm install --prefix panel
PANEL_API_KEY='use-a-long-random-secret' npm run panel:start
```

Open `http://127.0.0.1:4173`. The dashboard asks for the API key on first use. Do not expose the panel publicly with the default `change-me` key.

Each website runs in its own resource-limited Node.js container. The entry file must listen on port `3000` and bind to `0.0.0.0`. A project's optional `package.json` may include dependencies and a `start` script in the form `node index.js`; dependency install scripts are disabled in hosted containers.

Panel data and WhatsApp session credentials are stored in `panel/data`. Back up this directory before moving the panel. A deployment platform must provide persistent storage and access to a Docker daemon for website provisioning; a basic free web-service deployment without Docker socket access cannot provision sites.

To run the image with website provisioning, build it and mount both the Docker socket and a persistent host directory at the same path the panel uses:

```sh
docker build -t orbit-host .
docker run --name orbit-host --restart unless-stopped \
  -p 4173:4173 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /var/lib/orbit-host:/var/lib/orbit-host \
  -e PANEL_DATA_DIR=/var/lib/orbit-host \
  -e PANEL_API_KEY='use-a-long-random-secret' \
  orbit-host
```

The shared data path must be identical inside the panel and on the Docker host because hosted projects are bind-mounted into their Node.js containers. Access to the Docker socket grants the panel broad control over the host, so only run it on a machine you control, use a unique secret, and do not expose it directly to the public internet. Free web-service platforms generally do not provide this socket or persistent storage; they can host a demo dashboard but not a working website-provisioning service.
