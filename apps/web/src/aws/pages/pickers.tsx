// Form parts that several pages share: a subnet per Availability Zone, and security groups.
import { aws } from "@packetwalk/engine";
import { useAwsStore } from "../store";

/** A list per Availability Zone, so that there's never more than one subnet in each. `value` is by zone. */
export function ZonePicker({ vpcId, value, onChange }: { vpcId: string; value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const { topology: t } = useAwsStore();
  return (
    <fieldset className="aws-groups">
      <legend>Subnets, one per Availability Zone</legend>
      <div className="form-grid">
        {aws.AVAILABILITY_ZONES.map((az) => {
          const subnets = t.subnets.filter((s) => s.vpcId === vpcId && s.az === az);
          return (
            <label key={az}>{az}
              <select value={subnets.some((s) => s.id === value[az]) ? value[az] : ""} disabled={!subnets.length} onChange={(e) => onChange({ ...value, [az]: e.target.value })}>
                <option value="">{subnets.length ? "Not in this zone" : "No subnets here"}</option>
                {subnets.map((s) => <option key={s.id} value={s.id}>{aws.labelOf(s)}, {s.cidr}</option>)}
              </select>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
export const zonesOf = (subnets: aws.Subnet[]): Record<string, string> => Object.fromEntries([...subnets].reverse().map((s) => [s.az, s.id]));
/** The subnets picked that are in this VPC. */
export const picked = (t: aws.AwsTopology, vpcId: string, value: Record<string, string>) => aws.AVAILABILITY_ZONES.map((az) => value[az]).filter((id) => t.subnets.some((s) => s.id === id && s.vpcId === vpcId));

/** One tick box per security group of the VPC. */
export function GroupPicker({ vpcId, value, onChange }: { vpcId: string; value: string[]; onChange: (ids: string[]) => void }) {
  const { topology: t } = useAwsStore();
  return (
    <fieldset className="aws-groups">
      <legend>Security groups</legend>
      {t.securityGroups.filter((g) => g.vpcId === vpcId).map((g) => (
        <label key={g.id}><input type="checkbox" className="aws-check" checked={value.includes(g.id)} onChange={(e) => onChange(e.target.checked ? [...value, g.id] : value.filter((x) => x !== g.id))} /> {aws.labelOf(g)}</label>
      ))}
    </fieldset>
  );
}
