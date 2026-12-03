import { usePathname } from "expo-router";
import { Button, Typography } from "heroui-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  retrySlashAutoConfirmPreference,
  useSlashAutoConfirmPreference,
} from "@/shared/lib/slash-auto-confirm-preference";
import { shouldShowSlashAutoConfirmSaveFailureNotice } from "@/shared/lib/slash-auto-confirm-preference-writer";
import { useText } from "@/shared/lib/text";

export function SlashAutoConfirmSaveFailureNotice() {
  const { t } = useText();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const state = useSlashAutoConfirmPreference((current) => current);

  if (!shouldShowSlashAutoConfirmSaveFailureNotice(state, pathname)) return null;

  return (
    <View pointerEvents="box-none" className="absolute inset-0 z-[1000]">
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="mx-3 gap-3 rounded-grouped border border-danger bg-grouped p-4"
        style={{ marginTop: insets.top + 8 }}
      >
        <Typography.Paragraph className="text-danger-text">
          {t("mobile.settings.slashAutoConfirm.disableFailed")}
        </Typography.Paragraph>
        <Button
          size="sm"
          variant="secondary"
          isDisabled={state.pending}
          onPress={() => void retrySlashAutoConfirmPreference(state.requestId)}
        >
          <Button.Label>{t("common.retry")}</Button.Label>
        </Button>
      </View>
    </View>
  );
}
