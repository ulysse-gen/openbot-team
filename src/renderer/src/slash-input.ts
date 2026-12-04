import { isSlashInput } from "@openbot/contracts/slash-commands";
import { toast } from "@openbot/ui";
import { currentText } from "@openbot/ui/text";

export function refuseUnsupportedSlash(text: string): boolean {
  if (!isSlashInput(text)) return false;
  toast.info(currentText().t("composer.slash.unsupported"), { id: "composer-slash-refused" });
  return true;
}
