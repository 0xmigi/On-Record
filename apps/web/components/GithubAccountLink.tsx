import Link from "next/link";
import { githubHref } from "@/lib/api";

/** The GitHub account an address belongs under: picture and name, opening
 *  the account's page. */
export function GithubAccountLink({ owner, title }: { owner: string; title: string }) {
  return (
    <Link className="receipt-link builder-github" prefetch={false} href={githubHref(owner)} title={title}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="github-account-img" src={`https://github.com/${owner}.png?size=32`} alt="" width={14} height={14} />
      {owner}
    </Link>
  );
}
