// Page parts of the AWS side.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { awsHref } from "../shared/nav";
import { BladeLayout, Cmd, Empty, type MenuItem } from "../shared/ui";
import { useAwsStore } from "./store";

/** A refused action, as the EC2 API words it: its code, then the reason. */
export function Refusal({ error, onDismiss }: { error?: aws.AwsError; onDismiss?: () => void }) {
  if (!error) return null;
  return (
    <div className="banner bad" role="alert">
      <strong className="mono">{error.code}</strong> {error.message}
      {onDismiss && <> <button type="button" className="link" onClick={onDismiss}>Dismiss</button></>}
    </div>
  );
}

/** Run an engine action and keep its refusal for `Refusal`. `run` returns the new id (or true), or undefined when refused. */
export function useAction() {
  const { attempt } = useAwsStore();
  const [error, setError] = useState<aws.AwsError>();
  const run = (action: (t: aws.AwsTopology) => aws.Result): string | true | undefined => {
    const r = attempt(action);
    setError(r.error);
    return r.error ? undefined : r.id ?? true;
  };
  return { error, run, clear: () => setError(undefined) };
}

/** A resource's name, or a dash: the console shows "–" when there's no Name tag. */
export const Name = ({ of }: { of: aws.Resource }) => <>{aws.nameOf(of) || "–"}</>;

/** Link to a resource by its id, with its name beside it when it has one. */
export function ResourceLink({ page, of }: { page: string; of?: aws.Resource }) {
  if (!of) return <>–</>;
  const name = aws.shownName(of);
  return <><a className="mono" href={awsHref(page, of.id)}>{of.id}</a>{name && ` | ${name}`}</>;
}

export function AwsBlade(props: { page: string; list: string; resource: aws.Resource; type: string; icon: string; tabs: MenuItem[]; tab: string; actions: ReactNode; children: ReactNode }) {
  const { resource: r, page } = props;
  const title = aws.shownName(r) || r.id;
  const tabs = [...props.tabs, { key: "tags", label: "Tags" }];
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: props.list, to: awsHref(page) }, { label: title }]} title={title} type={`${props.type} ${r.id}`} icon={props.icon}
      menu={tabs} active={props.tab} tabHref={(tab) => awsHref(page, r.id, tab)} commands={props.actions}>
      {/* The children stay on the Tags tab too: they hold the refusal of an action such as Delete. */}
      {tabs.some((x) => x.key === props.tab) ? props.children : <Empty>There's no tab at this address.</Empty>}
      {props.tab === "tags" && <TagsTab key={r.id} resource={r} />}
    </BladeLayout>
  );
}

export function AwsNotFound({ what, page, list }: { what: string; page: string; list: string }) {
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: list, to: awsHref(page) }]} title="Not found" type={`No ${what} at this address`} icon="i-home">
      <p>It may have been deleted. <a href={awsHref(page)}>Go to {list}</a></p>
    </BladeLayout>
  );
}

/** Delete, after a confirmation, then go to the list. */
export function DeleteButton({ label, confirmText, back, run, action }: { label: string; confirmText: string; back: string; run: ReturnType<typeof useAction>["run"]; action: (t: aws.AwsTopology) => aws.Result }) {
  return <Cmd onClick={() => { if (confirm(confirmText) && run(action)) window.location.hash = back; }}>{label}</Cmd>;
}

function TagsTab({ resource }: { resource: aws.Resource }) {
  const { error, run, clear } = useAction();
  const [tags, setTags] = useState(resource.tags);
  const set = (i: number, change: Partial<aws.Tag>) => setTags(tags.map((g, j) => (j === i ? { ...g, ...change } : g)));
  const changed = JSON.stringify(tags) !== JSON.stringify(resource.tags);
  return (
    <form onSubmit={(e) => { e.preventDefault(); run((t) => aws.setTags(t, resource.id, tags)); }}>
      <p className="hint">The tag with the key <code>Name</code> is the name shown across the console, except for security groups and prefix lists, which have a name of their own. AWS itself gives it no meaning, so two resources can share a name.</p>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Key</th><th>Value</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {tags.map((g, i) => (
              <tr key={i}>
                <td><input aria-label={`Key of tag ${i + 1}`} value={g.key} onChange={(e) => set(i, { key: e.target.value })} /></td>
                <td><input aria-label={`Value of tag ${i + 1}`} value={g.value} onChange={(e) => set(i, { value: e.target.value })} /></td>
                <td><button type="button" className="link" aria-label={`Remove tag ${i + 1}`} onClick={() => setTags(tags.filter((_, j) => j !== i))}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {tags.length === 0 && <Empty>No tags.</Empty>}
      <div className="actions">
        <button type="button" className="cmd" onClick={() => setTags([...tags, { key: tags.some((g) => g.key === "Name") ? "" : "Name", value: "" }])}>Add new tag</button>
        <button type="submit" className="cmd primary" disabled={!changed}>Save</button>
      </div>
    </form>
  );
}
