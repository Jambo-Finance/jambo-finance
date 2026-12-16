import english from "../../../message-catalogs/en.json";
import swahili from "../../../message-catalogs/sw.json";
import type { Locale } from "@/localization/routing";

// Shared public chrome consumes the existing catalogs instead of copying wording.
export function getPublicLabels(locale: Locale) {
  const messages = locale === "sw" ? swahili : english;
  const { Landing, LocaleNavigation, ThemeSwitch } = messages;
  return {
    header: {
      home: LocaleNavigation.home,
      navigation: LocaleNavigation.navigation,
      language: LocaleNavigation.label,
      howItWorks: Landing.Hero.howItWorks,
      estimatePreview: Landing.Navigation.estimatePreview,
      ...ThemeSwitch,
      about: Landing.Continuation.Footer.about,
      help: Landing.Navigation.help,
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
