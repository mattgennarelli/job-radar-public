import { CriteriaEditor } from "@/components/CriteriaEditor";
import { Steps } from "@/components/Steps";
import { setup } from "@/lib/account";
import { EMPTY_CONFIG, otherSettings, toForm } from "@/lib/criteria-form";
import { requireUser } from "@/lib/supabase";

export default async function Criteria() {
  const { db } = await requireUser();
  const { data, error } = await db.from("criteria").select("config, version").maybeSingle();
  if (error) throw new Error("could not load your criteria");
  const has = await setup(db);
  return (
    <>
      {has.profile && has.criteria ? null : <Steps current={2} />}
      <h1>{data ? "Criteria" : "What are you looking for?"}</h1>
      <p className="muted">{data ? "Which jobs get matched to you." : "Add at least one kind of work. Places, pay and levels start open; narrow them if you like. You can change all of it later."}</p>
      <CriteriaEditor version={data?.version ?? 0} start={toForm((data?.config ?? EMPTY_CONFIG) as Record<string, unknown>)} others={otherSettings((data?.config ?? EMPTY_CONFIG) as Record<string, unknown>)} />
    </>
  );
}
