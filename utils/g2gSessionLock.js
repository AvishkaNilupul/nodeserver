// Serialize rotating G2G login exchanges across worker and CLI processes.
// Keep the OS flock on a descriptor owned by THIS Node process. Python's
// standard-library fcntl only acquires the inherited descriptor; exiting the
// helper leaves Node's shared open file description locked until finally (or
// process death). Never unlink the file: that would create a second lock inode.
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");

const settingsFile = process.env.SETTINGS_FILE
  ? path.resolve(process.env.SETTINGS_FILE)
  : path.join(__dirname, "settings.json");
const lockFile = settingsFile + ".g2g-auth.lock";
const ACQUIRE = `
import fcntl, sys, time
end = time.monotonic() + float(sys.argv[1]) / 1000
while True:
    try:
        fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() >= end:
            sys.exit(2)
        time.sleep(0.025)
`;

async function acquire(fd, waitMs) {
  await new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", ACQUIRE, String(waitMs)], {
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    // No credential material enters the helper. Keep error text generic so a
    // system error cannot accidentally echo unrelated environment contents.
    child.stderr.resume();
    child.once("error", () =>
      reject(new Error("G2G auth lock requires Python 3 with fcntl")),
    );
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            code === 2
              ? "G2G session renewal is busy in another process; retry later"
              : "G2G auth lock could not be acquired; nothing renewed",
          ),
        );
    });
  });
}

async function withG2gSessionLock(
  fn,
  { file = lockFile, waitMs = 60000 } = {},
) {
  const handle = await fs.open(file, "a+", 0o600);
  let held = false;
  try {
    await acquire(handle.fd, waitMs);
    held = true;
    return await fn({
      assertOwned: async () => {
        if (!held)
          throw new Error("G2G session renewal lost its lock; nothing saved");
      },
    });
  } finally {
    held = false;
    await handle.close();
  }
}

module.exports = { withG2gSessionLock };
