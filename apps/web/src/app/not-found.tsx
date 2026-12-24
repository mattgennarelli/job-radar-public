import Link from "next/link";

export default function NotFound() {
  return <main className="narrow"><h1>There is no page here</h1><p>The address may be mistyped or out of date.</p><p><Link href="/matches">Go to your matches</Link></p></main>;
}
