import { getTranslations } from "next-intl/server";
import { AuthenticationSlideshow } from "./slideshow";

export async function AuthenticationBackground() {
  const t = await getTranslations("Authentication.Slideshow");

  return <AuthenticationSlideshow labels={{ pause: t("pause"), play: t("play") }} />;
}
