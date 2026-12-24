import { candidateYoe, ParsedProfile } from "@job-radar/core";
import { ProfileEditor } from "@/components/ProfileEditor";
import { Steps } from "@/components/Steps";
import { setup } from "@/lib/account";
import { toDraft } from "@/lib/profile-form";
import { requireUser } from "@/lib/supabase";

export default async function Profile() {
  const { db } = await requireUser();
  const { data, error } = await db.from("profiles").select("resume_text, parsed_profile, version").maybeSingle();
  if (error) throw new Error("could not load your profile");
  const has = await setup(db);
  const p = ParsedProfile.parse(data?.parsed_profile ?? {});
  const excluded = (p as { yoe_exclude?: string[] }).yoe_exclude ?? [];
  return (
    <>
      {has.profile && has.criteria ? null : <Steps current={1} />}
      <h1>{data ? "Profile" : "Add your resume"}</h1>
      <ProfileEditor saved={data ? { draft: toDraft(data.parsed_profile), resumeText: data.resume_text as string, years: candidateYoe(data.resume_text as string, p) } : null} credits={p.yoe_credits} excluded={excluded} />
    </>
  );
}
