# Built on the already-deployed Steam runtime; retains its pinned dependencies.
FROM steam-booster:7834ba7
COPY --chown=node:node worker.cjs /app/alienware-worker.cjs
CMD ["node", "/app/alienware-worker.cjs"]
