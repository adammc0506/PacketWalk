// Amazon S3 general purpose buckets, to have something to reach. Names and steps follow https://docs.aws.amazon.com/AmazonS3/latest/userguide/create-bucket-overview.html
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

export function BucketsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "General purpose buckets" }]} title="General purpose buckets" type="Amazon S3 storage, outside your VPCs" icon="i-s3"
      commands={<Cmd onClick={() => setCreating(true)}>Create bucket</Cmd>}>
      <Equivalent cloud="aws" page="buckets" />
      {creating && <CreateBucket onClose={() => setCreating(false)} />}
      {t.buckets.length === 0 ? <Empty>No buckets yet. Create one, then see from an instance's terminal which way traffic to it goes.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>AWS Region</th></tr></thead>
            <tbody>{t.buckets.map((b) => <tr key={b.id}><td><a href={awsHref("buckets", b.id)}>{b.id}</a></td><td>{aws.REGION.name} {aws.REGION.code}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">A bucket is in a Region, not in a VPC. Instances reach it at a public address, unless a <a href={awsHref("endpoints")}>VPC endpoint</a> for Amazon S3 takes them there privately. Objects, bucket policies and settings aren't simulated.</p>
    </BladeLayout>
  );
}

function CreateBucket({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createBucket(d, { name })); if (id) window.location.hash = awsHref("buckets", String(id)); }}>
      <h2>Create bucket</h2>
      <Refusal error={error} />
      <div className="form-grid"><label>Bucket name<input className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-data" required /></label></div>
      <p className="hint">3 to 63 lowercase letters, numbers, periods and hyphens. You can't change it later. On AWS no other account may have the name already, which PacketWalk can't check.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create bucket</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "properties", label: "Properties" }];

export function BucketPage({ id, tab = "properties" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const b = t.buckets.find((x) => x.id === id);
  if (!b) return <AwsNotFound what="bucket" page="buckets" list="General purpose buckets" />;
  const endpoints = t.vpcEndpoints.filter((e) => e.service === "s3");
  return (
    <AwsBlade page="buckets" list="General purpose buckets" resource={b} type="Bucket" icon="i-s3" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete bucket" back={awsHref("buckets")} run={run} action={(d) => aws.deleteBucket(d, id)} confirmText={`Delete the bucket ${id}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "properties" && (
        <>
          <Essentials rows={[
            ["Bucket name", <span className="mono">{id}</span>],
            ["AWS Region", `${aws.REGION.name} ${aws.REGION.code}`],
            ["Amazon Resource Name (ARN)", <span className="mono">arn:aws:s3:::{id}</span>],
            ["Host name", <span className="mono">{id}.{aws.serviceOf("s3").host}</span>],
            ["Public access", "Blocked, the default"],
            ["Objects", "None: they aren't simulated"],
          ]} />
          {endpoints.length > 0 && <div className="grid-wrap aws-after"><table className="grid">
            <thead><tr><th>VPC endpoint</th><th>Type</th><th>Policy allows this bucket</th></tr></thead>
            <tbody>{endpoints.map((e) => <tr key={e.id}><td><ResourceLink page="endpoints" of={e} /></td><td>{e.type === "gateway" ? "Gateway" : "Interface"}</td><td>{aws.policyAllows(e.policy, id) ? "Yes" : "No"}</td></tr>)}</tbody>
          </table></div>}
          <p className="hint">Try <code>aws s3 ls s3://{id}</code> in an instance's Terminal tab. It says which way the request went. The instance is taken to have the AWS CLI and a role that may list your buckets.</p>
        </>
      )}
    </AwsBlade>
  );
}
