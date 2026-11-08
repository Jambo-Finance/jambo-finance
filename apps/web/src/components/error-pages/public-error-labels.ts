import english from "../../../message-catalogs/en.json";
import swahili from "../../../message-catalogs/sw.json";
import type { Locale } from "@/localization/routing";

// Consume the existing public catalogs; error catalogs never own copied nav text.
export function getPublicErrorLabels(locale: Locale) {
  const messages = locale === "sw" ? swahili : english;
  const { Landing, LocaleNavigation, ThemeSwitch } = messages;
  return {
    header: {
      home: LocaleNavigation.home,
      navigation: LocaleNavigation.navigation,
      language: LocaleNavigation.label,
      howItWorks: Landing.Hero.howItWorks,
      ...ThemeSwitch,
      about: Landing.Continuation.Footer.about,
      contact: Landing.Navigation.contact,
      blog: Landing.Navigation.blog,
      openMenu: Landing.Navigation.openMenu,
      closeMenu: Landing.Navigation.closeMenu,
    },
    footer: {
      Footer: Landing.Continuation.Footer,
      Accessibility: Landing.Continuation.Accessibility,
    },
    navigation: Landing.Navigation,
  };
}
