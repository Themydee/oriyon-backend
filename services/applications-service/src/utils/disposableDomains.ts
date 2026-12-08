// Disposable / throwaway email domains refused on public forms (layer 3).
// Not exhaustive — it covers the widely used services. Add new ones as they
// appear in submissions (lower case, no leading "@"). Subdomains of a listed
// domain are matched too.
//
// NOTE: an identical copy lives in notifications-service/src/utils/
// disposableDomains.ts. Keep the two in step.
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "10minutemail.com", "10minutemail.net", "10minutemail.co.uk", "10minemail.com", "20minutemail.com",
  "anonbox.net", "anonymbox.com", "binkmail.com", "bobmail.info", "burnermail.io",
  "chammy.info", "cool.fr.nf", "courriel.fr.nf", "crazymailing.com", "cuvox.de", "dayrep.com",
  "deadaddress.com", "despam.it", "discard.email", "discardmail.com", "discardmail.de",
  "dispostable.com", "dodgeit.com", "dodgit.com", "dropmail.me", "dumpmail.de", "dumpyemail.com",
  "einrot.com", "email-fake.com", "emailfake.com", "emailondeck.com", "emailtemporanea.com",
  "emailtemporanea.net", "emailtemporar.ro", "emailthe.net", "emailwarden.com", "emailx.at.hm",
  "fakeinbox.com", "fakemail.net", "fakemailgenerator.com", "fastacura.com", "filzmail.com",
  "fleckens.hu", "getairmail.com", "getnada.com", "gishpuppy.com", "grr.la", "guerrillamail.biz",
  "guerrillamail.com", "guerrillamail.de", "guerrillamail.info", "guerrillamail.net",
  "guerrillamail.org", "guerrillamailblock.com", "gustr.com", "harakirimail.com", "hidemail.de",
  "hmamail.com", "incognitomail.com", "incognitomail.org", "inboxbear.com", "inboxkitten.com",
  "jetable.com", "jetable.fr.nf", "jetable.net", "jetable.org", "jourrapide.com", "kasmail.com",
  "killmail.com", "killmail.net", "klzlk.com", "koszmail.pl", "kurzepost.de", "letthemeatspam.com",
  "lroid.com", "mail-temp.com", "mail.tm", "mail7.io", "mailcatch.com", "maildrop.cc", "maileater.com",
  "mailexpire.com", "mailforspam.com", "mailfreeonline.com", "mailinater.com", "mailinator.com",
  "mailinator.net", "mailinator.org", "mailinator2.com", "mailmetrash.com", "mailmoat.com",
  "mailnator.com", "mailnesia.com", "mailnull.com", "mailpoof.com", "mailsac.com",
  "mailtemp.info", "mailtothis.com", "meltmail.com", "mintemail.com", "moakt.com", "mohmal.com",
  "mt2015.com", "mvrht.com", "my10minutemail.com", "mytemp.email", "mytrashmail.com", "nada.email",
  "nospam.ze.tc", "nowmymail.com", "objectmail.com", "obobbo.com", "oneoffemail.com",
  "pokemail.net", "proxymail.eu", "rcpt.at", "rhyta.com", "rmqkr.net", "sharklasers.com",
  "shitmail.me", "sofimail.com", "spam4.me", "spambog.com", "spambox.us",
  "spamfree24.org", "spamherelots.com", "spamhole.com", "spaml.de", "spammotel.com",
  "spamspot.com", "spamthis.co.uk", "superrito.com", "supermailer.jp", "teleworm.us", "temp-mail.io",
  "temp-mail.org", "temp-mail.ru", "tempail.com", "tempinbox.com", "tempmail.com", "tempmail.de",
  "tempmail.net", "tempmail.plus", "tempmailaddress.com", "tempmailo.com", "tempmails.net",
  "tempr.email", "temporaryemail.net", "temporaryinbox.com", "thankyou2010.com", "throwam.com",
  "throwawayemailaddress.com", "throwawaymail.com", "tmail.ws", "tmailinator.com", "tmpmail.net",
  "tmpmail.org", "trash-mail.com", "trash-mail.de", "trashmail.com", "trashmail.de", "trashmail.io",
  "trashmail.me", "trashmail.net", "trashmail.org", "trashmailer.com", "trbvm.com", "veryrealemail.com",
  "wegwerfmail.de", "wegwerfmail.net", "wegwerfmail.org", "yopmail.com", "yopmail.fr", "yopmail.net",
  "zetmail.com", "zoemail.org",
]);
