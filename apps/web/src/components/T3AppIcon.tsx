// The production icon, as GitHub shows the app, whatever this build's channel.
import contextAppIconUrl from "../../../../assets/context/web-apple-touch-180.png";
import t3AppIconUrl from "../../../../assets/prod/t3-black-web-apple-touch-180.png";
import { IS_CONTEXT_BRAND } from "../branding";

export function T3AppIcon(props: { readonly className?: string }) {
  return (
    <img
      src={IS_CONTEXT_BRAND ? contextAppIconUrl : t3AppIconUrl}
      alt=""
      className={props.className}
    />
  );
}
