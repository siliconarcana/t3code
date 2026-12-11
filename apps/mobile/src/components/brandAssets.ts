import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/lathe/dev/blueprint-web-apple-touch-180.png")
    : appVariant === "preview"
      ? require("../../../../assets/lathe/nightly/nightly-web-apple-touch-180.png")
      : require("../../../../assets/lathe/prod/lathe-black-web-apple-touch-180.png");
