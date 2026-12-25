import type { ReactNode } from "react";
import { Command, SETUP_COMMAND, useInstallUrl } from "./Start";

export interface SetupStatus {
  name: string;
  admin: boolean;
  /** Repos the GitHub app reaches. Null for admin tokens, which reach everything. */
  repos: number | null;
  cliSignedIn: boolean;
  sessions: number;
  memories: number;
}

function Step({
  done,
  title,
  children,
}: {
  done: boolean;
  title: string;
  children?: ReactNode;
}) {
  return (
    <li className="step-item" data-done={done}>
      <span className="step-n" role="img" aria-label={done ? "done" : "to do"}>
        {done ? "✓" : ""}
      </span>
      <div>
        <h3>{title}</h3>
        {!done && children}
      </div>
    </li>
  );
}

/** The Memories tab for someone with no memories yet: what's left to set up, ticked off as it happens. */
export function Welcome({ status }: { status: SetupStatus }) {
  const installUrl = useInstallUrl();
  const reposOk = status.repos === null || status.repos > 0;
  // A manual token has no separate CLI sign-in. The first upload confirms it works.
  const machineReady =
    status.cliSignedIn || (status.admin && status.sessions > 0);
  return (
    <section className="welcome card bg-base-100 border-base-300 border p-6">
      <h2 className="text-lg font-semibold">Welcome, {status.name}</h2>
      <p className="opacity-80">
        Three steps, and your agent starts remembering. This page ticks them off
        as they happen.
      </p>
      <ol className="steps-list">
        <Step
          done={reposOk}
          title={
            status.repos === null
              ? "This token reaches every repo"
              : status.repos > 0
                ? `The GitHub app reaches ${status.repos} repo${status.repos === 1 ? "" : "s"}`
                : "Give the GitHub app your repos"
          }
        >
          <p>
            Impression works only in repos the app can see.{" "}
            {installUrl && (
              <a className="link" href={installUrl}>
                Choose repos
              </a>
            )}
          </p>
        </Step>
        <Step
          done={machineReady}
          title={
            machineReady
              ? "A machine is set up"
              : status.admin
                ? "Set up your machine if you haven't already"
                : "Run setup on the machine you code on"
          }
        >
          {status.admin && (
            <>
              <p className="text-sm opacity-80">
                Sign in to this server first. Replace <code>imp_...</code> with
                your token.
              </p>
              <Command
                text={`npx @aglowinthefield/impression login --url ${location.origin} --token imp_...`}
              />
            </>
          )}
          <Command text={SETUP_COMMAND} />
          <p className="text-sm opacity-80">
            Setup installs Impression into your agents. Needs Node 22 or later.
            {status.admin &&
              " This step ticks off when your first session arrives."}
          </p>
        </Step>
        <Step
          done={status.sessions > 0}
          title={
            status.sessions > 0
              ? "Your first session arrived."
              : "Start a session in one of those repos"
          }
        >
          <p className="text-sm opacity-80">
            Look for <em>Impression is on</em> when you start. Impression looks
            for decisions to remember after your agent sends the session.
          </p>
        </Step>
      </ol>
      <p>
        To save a decision now, tell your agent what matters and say{" "}
        <em>“Remember this in Impression.”</em> Then start a new session in the
        same repo and ask about it.
      </p>
      <p className="text-sm">
        <a className="link" href="/start">
          More about how it works
        </a>
      </p>
    </section>
  );
}
