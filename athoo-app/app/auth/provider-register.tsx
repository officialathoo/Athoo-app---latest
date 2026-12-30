import { Icon } from "@/components/ui/Icon";
import { ServiceMultiSelect } from "@/components/auth/ServiceMultiSelect";
import { brandConfig } from "@/config/brand";
import * as ImagePicker from "expo-image-picker";
import { checkedPickerResult } from "@/utils/mediaPicker";
import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams } from "expo-router";
import React, { useMemo, useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { OtpModal } from "@/components/ui/OtpModal";
import { SuccessModal } from "@/components/ui/SuccessModal";
import { useAuth } from "@/context/AuthContext";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { createAuthPalette } from "@/design/authPalette";
import { getCategoryAppearance } from "@/utils/categoryAppearance";
import type { AthooTheme } from "@/design/theme";
import { redesign } from "@/design/redesign";
import { useCategories } from "@/context/CategoriesContext";
import { api } from "@/services/api";
import { uploadPickedImage } from "@/services/storage";
import { LegalAcceptanceCheckbox, LEGAL_VERSION } from "@/components/ui/LegalAcceptanceCheckbox";
import { CityPicker } from "@/components/ui/CityPicker";
import { apiErrorToMessage } from "@/lib/apiError";
import { createOperationGate } from "@/services/operationGate";

type InputFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  keyboardType?: any;
  secure?: boolean;
  required?: boolean;
  multiline?: boolean;
  maxLength?: number;
};

function InputField({
  label,
  value,
  onChange,
  placeholder,
  keyboardType,
  secure,
  required,
  multiline,
  maxLength,
}: InputFieldProps) {
  const { theme } = useTheme();
  const { textAlign, writingDirection, direction } = useLang();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const localizedText = useMemo(() => ({ textAlign, writingDirection }), [textAlign, writingDirection]);
  const localizedRow = direction === "rtl" ? styles.rowReverse : undefined;

  return (
    <View style={styles.inputGroup}>
      <Text style={[styles.label, localizedText]}>
        {label} {required && <Text style={{ color: theme.colors.danger }}>*</Text>}
      </Text>

      <View
        style={[
          styles.inputWrapper,
          localizedRow,
          multiline && { minHeight: 80, alignItems: "flex-start" },
        ]}
      >
        <TextInput
          style={[
            styles.input,
            localizedText,
            multiline && { textAlignVertical: "top", paddingTop: 4 },
          ]}
          value={value}
          onChangeText={onChange}
          placeholder={placeholder}
          placeholderTextColor={theme.colors.textMuted}
          keyboardType={keyboardType || "default"}
          secureTextEntry={secure}
          multiline={multiline}
          maxLength={maxLength}
          blurOnSubmit={!multiline}
        />
        {maxLength ? (
          <Text style={styles.charCount}>
            {value.length}/{maxLength}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const STEPS = [
  { title: "Personal Info", icon: "user", desc: "Basic details" },
  { title: "Documents", icon: "file-text", desc: "CNIC & certificates" },
  { title: "Verification", icon: "shield", desc: "Phone & review" },
];

const DOC_ITEMS = [
  { id: "cnic_front", label: "CNIC Front", icon: "credit-card", required: true, hint: "Clear photo of your CNIC front side" },
  { id: "cnic_back", label: "CNIC Back", icon: "credit-card", required: true, hint: "Clear photo of your CNIC back side" },
  { id: "selfie", label: "Live Selfie", icon: "camera", required: true, hint: "Take a selfie holding your CNIC" },
  { id: "video", label: "Introduction Video", icon: "video", required: false, hint: "Short 30-second intro video (optional)" },
  { id: "diploma", label: "Diploma / Certificate", icon: "award", required: false, hint: "Any relevant qualification or trade certificate" },
  { id: "police", label: "Police Verification Letter", icon: "shield", required: true, hint: "Character certificate from your local police station — mandatory for verification" },
] as const;

type DocItem = { id: string; label: string; icon: string; required: boolean; hint: string };

export default function ProviderRegisterScreen() {
  const { register, sendOtp, verifyOtpAndLogin } = useAuth();
  const { categories } = useCategories();
  const { theme } = useTheme();
  const auth = useMemo(() => createAuthPalette(theme), [theme]);
  const { translate: tr, textAlign, writingDirection, direction } = useLang();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const localizedText = useMemo(() => ({ textAlign, writingDirection }), [textAlign, writingDirection]);
  const isRtl = direction === "rtl";
  const localizedRow = isRtl ? styles.rowReverse : undefined;
  const steps = useMemo(() => STEPS.map((item) => ({ ...item, title: tr(item.title), desc: tr(item.desc) })), [tr]);
  const docItems = useMemo(() => DOC_ITEMS.map((item) => ({ ...item, label: tr(item.label), hint: tr(item.hint) })), [tr]);
  const { phone: phoneParam } = useLocalSearchParams<{ phone?: string }>();
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === "web" ? 67 : insets.top;

  const [step, setStep] = useState(0);
  const [loading, setLoading] = useState(false);
  const registrationGate = useMemo(() => createOperationGate(), []);
  const [sendingOtp, setSendingOtp] = useState(false);
  const [showOtp, setShowOtp] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [otpVerified, setOtpVerified] = useState(false);
  const [registrationToken, setRegistrationToken] = useState("");
  const [showCnicNotice, setShowCnicNotice] = useState(true);
  const [declarationAccepted, setDeclarationAccepted] = useState(false);
  const [legalAccepted, setLegalAccepted] = useState(false);
  const [uploadedDocs, setUploadedDocs] = useState<string[]>([]);
  const [docFiles, setDocFiles] = useState<Record<string, string>>({});
  const [otpHint, setOtpHint] = useState("");

  const [form, setForm] = useState({
    name: "",
    fatherName: "",
    cnic: "",
    cnicExpiry: "",
    cnicLifetime: false,
    policeIssuedAt: "",
    policeExpiresAt: "",
    phone: phoneParam || "",
    email: "",
    services: [] as string[],
    experience: "",
    city: "",
    address: "",
    bio: "",
    hourlyRate: "",
  });

  const update = (key: string, val: string) => setForm((p) => ({ ...p, [key]: val }));
  const updateBoolean = (key: "cnicLifetime", val: boolean) => setForm((p) => ({ ...p, [key]: val }));

  const validDateOnly = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T12:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };

  const toggleService = (id: string) => {
    setForm((p) => ({
      ...p,
      services: p.services.includes(id)
        ? p.services.filter((s) => s !== id)
        : [...p.services, id],
    }));
  };

  const handleDocUpload = async (doc: DocItem) => {
    if (docFiles[doc.id]) {
      Alert.alert(tr("Replace or Remove"), tr("What would you like to do with \"{{label}}\"?", { label: doc.label }), [
        { text: tr("Keep"), style: "cancel" },
        { text: tr("Replace"), onPress: () => launchPicker(doc) },
        {
          text: tr("Remove"), style: "destructive", onPress: () => {
            setDocFiles(prev => { const n = { ...prev }; delete n[doc.id]; return n; });
            setUploadedDocs(prev => prev.filter(d => d !== doc.id));
          }
        },
      ]);
      return;
    }
    if (doc.id === "selfie") {
      await launchCamera(doc);
    } else {
      Alert.alert(tr("Upload Document"), tr("Choose source for \"{{label}}\"", { label: doc.label }), [
        { text: tr("Camera"), onPress: () => { launchCamera(doc).catch((e) => Alert.alert(tr("Camera Error"), tr(apiErrorToMessage(e, "Could not open camera. Please try gallery instead.")))); } },
        { text: tr("Gallery"), onPress: () => { launchGallery(doc).catch((e) => Alert.alert(tr("Gallery Error"), tr(apiErrorToMessage(e, "Could not open photo library. Please try again.")))); } },
        { text: tr("Cancel"), style: "cancel" },
      ]);
    }
  };

  const launchPicker = (doc: DocItem) => {
    Alert.alert(tr("Upload Document"), tr("Choose source for \"{{label}}\"", { label: doc.label }), [
      { text: tr("Camera"), onPress: () => { launchCamera(doc).catch((e) => Alert.alert(tr("Camera Error"), tr(apiErrorToMessage(e, "Could not open camera. Please try gallery instead.")))); } },
      { text: tr("Gallery"), onPress: () => { launchGallery(doc).catch((e) => Alert.alert(tr("Gallery Error"), tr(apiErrorToMessage(e, "Could not open photo library. Please try again.")))); } },
      { text: tr("Cancel"), style: "cancel" },
    ]);
  };

  const launchCamera = async (doc: DocItem) => {
    const isVideo = doc.id === "video";
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (perm.status !== "granted") {
        Alert.alert(
          tr("Camera Permission Required"),
          tr("Please go to Settings → Athoo (or Expo Go) → allow Camera access, then try again.")
        );
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      const result = checkedPickerResult(await ImagePicker.launchCameraAsync({
        mediaTypes: isVideo ? ("videos" as const) : ("images" as const),
        quality: 0.85,
        ...(isVideo ? { videoMaxDuration: 30 } : { allowsEditing: false }),
      }));
      if (!result.canceled && result.assets?.[0]) {
        setDocFiles(prev => ({ ...prev, [doc.id]: result.assets[0].uri }));
        setUploadedDocs(prev => prev.includes(doc.id) ? prev : [...prev, doc.id]);
      }
    } catch (err: any) {
      Alert.alert(tr("Camera Error"), tr(apiErrorToMessage(err, "Could not open camera. Please try gallery instead.")));
    }
  };

  const launchGallery = async (doc: DocItem) => {
    const isVideo = doc.id === "video";
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (perm.status !== "granted") {
        Alert.alert(
          tr("Gallery Permission Required"),
          tr("Please go to Settings → Athoo (or Expo Go) → allow Photos access, then try again.")
        );
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      const result = checkedPickerResult(await ImagePicker.launchImageLibraryAsync({
        mediaTypes: isVideo ? ("videos" as const) : ("images" as const),
        quality: 0.85,
        ...(isVideo ? { videoMaxDuration: 30 } : { allowsEditing: false }),
      }));
      if (!result.canceled && result.assets?.[0]) {
        setDocFiles(prev => ({ ...prev, [doc.id]: result.assets[0].uri }));
        setUploadedDocs(prev => prev.includes(doc.id) ? prev : [...prev, doc.id]);
      }
    } catch (err: any) {
      Alert.alert(tr("Gallery Error"), tr(apiErrorToMessage(err, "Could not open photo library. Please try again.")));
    }
  };

  const handleSendRegistrationOtp = async () => {
    if (sendingOtp) return;
    if (!form.phone) {
      Alert.alert(tr("Enter phone number first"));
      return;
    }

    const cleaned = form.phone.trim().replace(/\D/g, "");
    const isPakistani = /^(92|0)?3\d{9}$/.test(cleaned);
    if (!isPakistani) {
      Alert.alert(
        tr("Invalid Phone"),
        tr("Please enter a valid Pakistani mobile number (e.g. 03XX-XXXXXXX).")
      );
      return;
    }

    setSendingOtp(true);
    try {
      const res = await sendOtp(
        form.phone,
        "registration",
        "provider",
        form.email || undefined
      );

      if (!res.success || res.error) {
        Alert.alert(
          tr("Failed"),
          tr(
            apiErrorToMessage(
              res.error || res.message,
              "Unable to send OTP. Please try again."
            )
          )
        );
        return;
      }

      if (__DEV__) setOtpHint(res.code || "");
      setShowOtp(true);

      if (__DEV__ && res.code) {
        Alert.alert(
          tr("Your OTP Code"),
          tr("Code: {{code}}\n\nEnter this code in the field below.", {
            code: res.code,
          }),
          [{ text: "OK" }]
        );
      }
    } finally {
      setSendingOtp(false);
    }
  };

  const validateStep0 = () => {
    if (!form.name || !form.fatherName || !form.cnic || !form.phone) {
      Alert.alert(tr("Required"), tr("Please fill all required fields marked with *"));
      return false;
    }
    if (form.cnic.length < 13) {
      Alert.alert(tr("Invalid CNIC"), tr("Enter a valid 13-digit CNIC number."));
      return false;
    }
    if (!form.cnicLifetime && !validDateOnly(form.cnicExpiry)) {
      Alert.alert(tr("CNIC Validity Required"), tr("Enter the CNIC valid-until date in YYYY-MM-DD format, or select Lifetime CNIC."));
      return false;
    }
    if (!form.cnicLifetime && form.cnicExpiry < new Date().toISOString().slice(0, 10)) {
      Alert.alert(tr("Expired CNIC"), tr("The CNIC valid-until date must be today or later."));
      return false;
    }
    if (!otpVerified) {
      Alert.alert(tr("Phone Not Verified"), tr("Please verify your phone number before continuing."));
      return false;
    }
    if (form.services.length === 0) {
      Alert.alert(tr("Services Required"), tr("Select at least one service you offer."));
      return false;
    }
    return true;
  };

  const validateStep1 = () => {
    if (!validDateOnly(form.policeIssuedAt) || !validDateOnly(form.policeExpiresAt)) {
      Alert.alert(tr("Police Verification Validity Required"), tr("Enter the police certificate issue and valid-until dates in YYYY-MM-DD format."));
      return false;
    }
    const today = new Date().toISOString().slice(0, 10);
    if (form.policeIssuedAt > today) {
      Alert.alert(tr("Invalid Issue Date"), tr("The police certificate issue date cannot be in the future."));
      return false;
    }
    if (form.policeExpiresAt < today || form.policeIssuedAt > form.policeExpiresAt) {
      Alert.alert(tr("Invalid Validity Dates"), tr("The police certificate must still be valid and its issue date must be before the valid-until date."));
      return false;
    }
    const required = docItems.filter(d => d.required).map(d => d.id);
    const missing = required.filter(r => !uploadedDocs.includes(r));
    if (missing.length > 0) {
      Alert.alert(tr("Documents Required"), tr("Please upload CNIC front, CNIC back, a live selfie, and the police verification letter."));
      return false;
    }
    return true;
  };

  const handleNext = () => {
    if (registrationGate.isActive()) return;
    if (step === 0 && !validateStep0()) return;
    if (step === 1 && !validateStep1()) return;
    if (step === 2) {
      handleSubmit();
      return;
    }
    if (step === 0 && !otpVerified) {
      setShowOtp(true);
      return;
    }
    setStep(step + 1);
  };

  const handleSubmit = async () => {
    if (!legalAccepted) {
      Alert.alert(tr("Required"), tr("Please accept the Terms of Service and Privacy Policy to continue."));
      return;
    }
    const release = registrationGate.acquire();
    if (!release) return;
    setLoading(true);
    try {
      const ok = await register({
        name: form.name,
        phone: form.phone,
        email: form.email || undefined,
        role: "provider",
        services: form.services,
        fatherName: form.fatherName.trim(),
        cnicNumber: form.cnic.replace(/\D/g, ""),
        cnicExpiry: form.cnicLifetime ? undefined : form.cnicExpiry,
        cnicLifetime: form.cnicLifetime,
        policeIssuedAt: form.policeIssuedAt,
        policeExpiresAt: form.policeExpiresAt,
        experience: form.experience.trim() || undefined,
        location: form.city ? `${form.city}${form.address ? ", " + form.address : ""}` : undefined,
        ratePerHour: form.hourlyRate ? parseInt(form.hourlyRate, 10) : undefined,
        termsAccepted: true,
        privacyAccepted: true,
        legalVersion: LEGAL_VERSION,
        registrationToken,
      });
      if (ok.success) {
        // Upload KYC documents to object storage and save to the API
        const docEntries = Object.entries(docFiles);
        if (docEntries.length > 0) {
          const docLabel: Record<string, string> = {
            cnic_front: "CNIC Front",
            cnic_back: "CNIC Back",
            selfie: "Live Selfie",
            video: "Introduction Video",
            diploma: "Diploma / Certificate",
            police: "Police Verification Letter",
          };
          const failedRequired: string[] = [];
          for (const [docId, localUri] of docEntries) {
            try {
              const ext = (localUri.split(/[?#]/)[0].split(".").pop() || "jpg").toLowerCase();
              const contentType = ext === "mp4" ? "video/mp4" : ext === "mov" ? "video/quicktime" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "heic" || ext === "heif" ? "image/heic" : "image/jpeg";
              const objectPath = await uploadPickedImage(localUri, `${docId}.${ext}`, contentType, undefined, "private");
              await api.postDocument({
                type: docId,
                label: docLabel[docId] || docId,
                url: objectPath,
                ...(docId === "cnic_front" || docId === "cnic_back" ? {
                  expiresAt: form.cnicLifetime ? undefined : form.cnicExpiry,
                  expiryNotApplicable: form.cnicLifetime,
                } : {}),
                ...(docId === "police" ? {
                  issuedAt: form.policeIssuedAt,
                  expiresAt: form.policeExpiresAt,
                  expiryNotApplicable: false,
                } : {}),
              });
            } catch {
              if (["cnic_front", "cnic_back", "selfie", "police"].includes(docId)) failedRequired.push(tr(docLabel[docId] || docId));
            }
          }
          if (failedRequired.length > 0) {
            Alert.alert(
              tr("Registration saved — documents need attention"),
              tr("Your account was created, but these required documents did not upload: {{documents}}. Please upload them again from Verification Documents.", { documents: failedRequired.join(", ") }),
              [{ text: tr("Manage Documents"), onPress: () => router.replace("/(provider)/verification-documents" as any) }],
            );
            return;
          }
        }

        setShowSuccess(true);
      } else {
        if (ok.errorCode === "REGISTRATION_CREATED_SIGN_IN") {
          Alert.alert(tr("Account created"), tr("Your account was created. Please sign in with your phone number instead of registering again."), [{ text: tr("Sign In"), onPress: () => router.replace({ pathname: "/auth/login", params: { role: "provider", phone: form.phone.trim() } } as any) }]);
          return;
        }
        Alert.alert(tr("Registration Error"), tr(apiErrorToMessage(ok.error, "Could not create account. Please try again.")));
      }
    } finally {
      setLoading(false);
      release();
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <View style={[styles.container, { paddingTop: topPad }]}>
        <LinearGradient
          colors={
            theme.dark
              ? [auth.emberInk, auth.emberDeep, auth.ember]
              : [theme.colors.secondaryPressed, theme.colors.secondary, auth.heroAmber]
          }
          style={styles.headerGrad}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
        >
          <Pressable accessibilityRole="button" accessibilityLabel={tr("Back")} style={styles.backBtn} onPress={() => step > 0 ? setStep(step - 1) : router.back()}>
            <Icon name={isRtl ? "arrow-right" : "arrow-left"} size={20} color={theme.colors.white} />
          </Pressable>
          <View style={[styles.providerBrandRow, localizedRow]}>
            <Image source={brandConfig.assets.appIcon} style={styles.providerBrandIcon} resizeMode="cover" />
            <View>
              <Text style={styles.providerBrandName}>{brandConfig.displayName}</Text>
              <Text style={[styles.providerBrandCaption, localizedText]}>{tr("Verified professional onboarding")}</Text>
            </View>
          </View>
          <Text style={[styles.headerTitle, localizedText]}>{tr("Provider Registration")}</Text>
          <Text style={[styles.headerSubtitle, localizedText]}>{tr("Join Athoo as a verified professional")}</Text>

          <View style={[styles.stepsRow, localizedRow]}>
            {steps.map((s, i) => (
              <React.Fragment key={i}>
                <View style={styles.stepItem}>
                  <View style={[styles.stepCircle, i === step && styles.stepActive, i < step && styles.stepDone]}>
                    {i < step
                      ? <Icon name="check" size={14} color={theme.colors.white} />
                      : <Icon name={s.icon as any} size={14} color={i === step ? theme.colors.primary : "rgba(255,255,255,0.4)"} />
                    }
                  </View>
                  <Text style={[styles.stepLabel, localizedText, i === step && styles.stepLabelActive]}>{s.title}</Text>
                </View>
                {i < steps.length - 1 && (
                  <View style={[styles.stepLine, i < step && styles.stepLineDone]} />
                )}
              </React.Fragment>
            ))}
          </View>
        </LinearGradient>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {step === 0 && (
            <View style={styles.formSection}>
              <Text style={styles.formSectionTitle}>
                <Icon name="user" size={15} color={theme.colors.primary} />{"  "}{tr("Personal Information")}
              </Text>

              <InputField label={tr("Full Name")} value={form.name} onChange={(v: string) => update("name", v)} placeholder={tr("As on CNIC")} required />
              <InputField label={tr("Father's Name")} value={form.fatherName} onChange={(v: string) => update("fatherName", v)} placeholder={tr("Father's full name")} required />
              <InputField
                label={tr("CNIC Number")}
                value={form.cnic}
                onChange={(v: string) => update("cnic", v.replace(/\D/g, "").slice(0, 13))}
                placeholder="3740012345678"
                keyboardType="numeric"
                required
                maxLength={13}
              />
              <Pressable
                style={[styles.declarationRow, localizedRow, { marginBottom: 10 }]}
                onPress={() => updateBoolean("cnicLifetime", !form.cnicLifetime)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: form.cnicLifetime }}
              >
                <View style={[styles.checkbox, form.cnicLifetime && styles.checkboxChecked]}>
                  {form.cnicLifetime && <Icon name="check" size={14} color={theme.colors.white} />}
                </View>
                <Text style={[styles.declarationText, localizedText]}>{tr("This CNIC has lifetime validity")}</Text>
              </Pressable>
              {!form.cnicLifetime && (
                <InputField
                  label={tr("CNIC Valid Until")}
                  value={form.cnicExpiry}
                  onChange={(v: string) => update("cnicExpiry", v.replace(/[^0-9-]/g, "").slice(0, 10))}
                  placeholder="YYYY-MM-DD"
                  keyboardType="numbers-and-punctuation"
                  required
                  maxLength={10}
                />
              )}
              <InputField
                label={tr("Phone Number")}
                value={form.phone}
                onChange={(v: string) => update("phone", v)}
                placeholder="03XX-XXXXXXX"
                keyboardType="phone-pad"
                required
              />
              {otpVerified && (
                <View style={[styles.verifiedRow, localizedRow]}>
                  <Icon name="check-circle" size={14} color={theme.colors.success} />
                  <Text style={[styles.verifiedText, localizedText]}>{tr("Phone number verified")}</Text>
                </View>
              )}
              {!otpVerified && (
                <Pressable
                  style={[styles.sendOtpBtn, sendingOtp && styles.btnDisabled]}
                  onPress={() => void handleSendRegistrationOtp()}
                  disabled={sendingOtp}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: sendingOtp }}
                  testID="provider-registration-send-otp"
                >
                  <Text style={[styles.sendOtpText, localizedText]}>
                    {sendingOtp ? tr("Sending...") : tr("Send Verification Code")}
                  </Text>
                </Pressable>
              )}
              {otpHint ? (
                <View style={[styles.verifiedRow, localizedRow]}>
                  <Icon name="info" size={14} color={theme.colors.secondary} />
                  <Text style={[styles.verifiedText, localizedText, { color: theme.colors.secondary }]}>{tr("OTP code: {{code}}", { code: otpHint })}</Text>
                </View>
              ) : null}
              <InputField label={tr("Email Address")} value={form.email} onChange={(v: string) => update("email", v)} placeholder="your@email.com" keyboardType="email-address" />

              <Text style={[styles.formSectionTitle, { marginTop: 12 }]}>
                <Icon name="tool" size={15} color={theme.colors.primary} />{"  "}{tr("Services & Details")}
              </Text>

              <ServiceMultiSelect
                options={categories.map((service) => {
                  const appearance = getCategoryAppearance(service, theme);
                  return {
                    id: String(service.id),
                    slug: service.slug || undefined,
                    name: service.name,
                    icon: service.icon || "tool",
                    accentColor: appearance.accent,
                  };
                })}
                selected={form.services}
                onToggle={toggleService}
                label={tr("Services Offered")}
                required
              />

              <InputField label={tr("Years of Experience")} value={form.experience} onChange={(v: string) => update("experience", v)} placeholder={tr("e.g. 5 years")} />
              <InputField
                label={tr("Hourly Rate (PKR)")}
                value={form.hourlyRate}
                onChange={(v: string) => update("hourlyRate", v.replace(/\D/g, ""))}
                placeholder="e.g. 1500"
                keyboardType="numeric"
              />
              <InputField
                label={tr("Professional Bio")}
                value={form.bio}
                onChange={(v: string) => update("bio", v)}
                placeholder={tr("Describe your expertise, experience, and what makes you the best choice...")}
                multiline
                maxLength={300}
              />
              <CityPicker value={form.city} onChange={(city) => update("city", city)} required testID="provider-city-picker" />
              <InputField label={tr("Area/Address")} value={form.address} onChange={(v: string) => update("address", v)} placeholder={tr("Your working area")} />
            </View>
          )}

          {step === 1 && (
            <View style={styles.formSection}>
              <Text style={styles.formSectionTitle}>
                <Icon name="file-text" size={15} color={theme.colors.primary} />{"  "}{tr("Document Upload")}
              </Text>
              <View style={[styles.infoBox, { marginBottom: 8 }]}>
                <Icon name="info" size={14} color={theme.colors.primary} />
                <Text style={styles.infoText}>
                  {tr("All documents are encrypted and reviewed only by Athoo's verification team. Your data is never shared publicly.")}
                </Text>
              </View>

              <View style={styles.validityCard}>
                <Text style={[styles.label, localizedText]}>{tr("Police Verification Validity")}</Text>
                <Text style={styles.validityHint}>{tr("Enter the exact dates printed on the certificate. Athoo does not assume a fixed validity period.")}</Text>
                <InputField
                  label={tr("Issue Date")}
                  value={form.policeIssuedAt}
                  onChange={(v: string) => update("policeIssuedAt", v.replace(/[^0-9-]/g, "").slice(0, 10))}
                  placeholder="YYYY-MM-DD"
                  keyboardType="numbers-and-punctuation"
                  required
                  maxLength={10}
                />
                <InputField
                  label={tr("Valid Until")}
                  value={form.policeExpiresAt}
                  onChange={(v: string) => update("policeExpiresAt", v.replace(/[^0-9-]/g, "").slice(0, 10))}
                  placeholder="YYYY-MM-DD"
                  keyboardType="numbers-and-punctuation"
                  required
                  maxLength={10}
                />
              </View>

              {docItems.map((doc) => {
                const uploaded = uploadedDocs.includes(doc.id);
                const fileUri = docFiles[doc.id];
                return (
                  <Pressable
                    key={doc.id}
                    style={[styles.docItem, uploaded && styles.docItemUploaded]}
                    onPress={() => handleDocUpload(doc)}
                  >
                    <View style={[styles.docIconBox, { backgroundColor: uploaded ? theme.colors.success + "15" : theme.colors.surfaceAlt }]}>
                      {fileUri ? (
                        <Image source={{ uri: fileUri }} style={styles.docThumb} />
                      ) : (
                        <Icon name={doc.icon as any} size={20} color={uploaded ? theme.colors.success : theme.colors.textSecondary} />
                      )}
                    </View>
                    <View style={{ flex: 1 }}>
                      <View style={[styles.docLabelRow, localizedRow]}>
                        <Text style={styles.docLabel}>{doc.label}</Text>
                        {doc.required && (
                          <Text style={[styles.docRequired, localizedText]}>{tr("Required")}</Text>
                        )}
                      </View>
                      <Text style={styles.docHint}>
                        {uploaded
                          ? tr("✓ Uploaded — tap to replace or remove")
                          : (doc.id === "selfie" ? tr("📷 Tap to open camera") : tr("📁 Tap for camera or gallery"))}
                      </Text>
                    </View>
                    <View style={[styles.docCheck, uploaded && styles.docCheckDone]}>
                      <Icon name={uploaded ? "check" : (doc.id === "selfie" ? "camera" : "upload")} size={14} color={uploaded ? theme.colors.white : theme.colors.textMuted} />
                    </View>
                  </Pressable>
                );
              })}

              <View style={[styles.policeBox, localizedRow]}>
                <Icon name="shield" size={16} color={theme.colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.policeTitle, localizedText]}>{tr("Police Verification")}</Text>
                  <Text style={styles.policeText}>
                    {tr("Upload a current police character certificate and enter the exact issue and valid-until dates printed on it. Athoo will remind you before renewal is due.")}
                  </Text>
                </View>
              </View>
            </View>
          )}

          {step === 2 && (
            <View style={styles.formSection}>
              <Text style={styles.formSectionTitle}>
                <Icon name="clock" size={15} color={theme.colors.primary} />{"  "}{tr("Under Review")}
              </Text>

              <View style={styles.reviewCard}>
                <View style={styles.reviewIconCircle}>
                  <Icon name="search" size={28} color={theme.colors.primary} />
                </View>
                <Text style={[styles.reviewTitle, localizedText]}>{tr("Your Application is Being Reviewed")}</Text>
                <Text style={styles.reviewText}>
                  {tr("Our team will verify your documents, CNIC, and police verification within 24-48 hours. You'll receive a notification once approved.")}
                </Text>

                <View style={styles.reviewChecklist}>
                  {[
                    "Identity verification (CNIC)",
                    "Document authenticity check",
                    "Police background check",
                    "Skills & experience review",
                  ].map((item, i) => (
                    <View key={i} style={[styles.checkRow, localizedRow]}>
                      <View style={styles.checkCircle}>
                        <Icon name="clock" size={11} color={theme.colors.primary} />
                      </View>
                      <Text style={[styles.checkText, localizedText]}>{tr(item)}</Text>
                    </View>
                  ))}
                </View>

                <View style={styles.reviewSummary}>
                  <Text style={[styles.reviewSummaryTitle, localizedText]}>{tr("Summary")}</Text>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("Name")}</Text><Text style={styles.summaryVal}>{form.name}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={styles.summaryKey}>CNIC</Text><Text style={styles.summaryVal}>{"*".repeat(9) + form.cnic.slice(-4)}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("CNIC Validity")}</Text><Text style={styles.summaryVal}>{form.cnicLifetime ? tr("Lifetime") : form.cnicExpiry}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("Police Verification")}</Text><Text style={styles.summaryVal}>{form.policeIssuedAt} – {form.policeExpiresAt}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("Phone")}</Text><Text style={styles.summaryVal}>{form.phone.slice(0, 4) + "***" + form.phone.slice(-3)}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("Services")}</Text><Text style={[styles.summaryVal, localizedText]}>{tr("{{count}} selected", { count: form.services.length })}</Text></View>
                  <View style={[styles.summaryRow, localizedRow]}><Text style={[styles.summaryKey, localizedText]}>{tr("Documents")}</Text><Text style={styles.summaryVal}>{tr("{{uploaded}}/{{total}} uploaded", { uploaded: uploadedDocs.length, total: docItems.length })}</Text></View>
                </View>
              </View>
            </View>
          )}

          {step === 2 && (
            <View style={styles.declarationBox}>
              <Pressable
                style={[styles.declarationRow, localizedRow]}
                onPress={() => setDeclarationAccepted(!declarationAccepted)}
              >
                <View style={[styles.checkbox, declarationAccepted && styles.checkboxChecked]}>
                  {declarationAccepted && <Icon name="check" size={14} color={theme.colors.white} />}
                </View>
                <Text style={styles.declarationText}>
                  {tr("I declare that all the information and documents provided above are true, accurate, and to the best of my knowledge.")}
                </Text>
              </Pressable>
              <View style={{ marginTop: 12 }}>
                <LegalAcceptanceCheckbox value={legalAccepted} onChange={setLegalAccepted} />
              </View>
            </View>
          )}

          <View style={styles.footer}>
            <Pressable
              style={[
                styles.nextBtn,
                loading && styles.btnDisabled,
                step === 2 && (!declarationAccepted || !legalAccepted) && styles.btnDisabled,
              ]}
              onPress={handleNext}
              disabled={loading || (step === 2 && (!declarationAccepted || !legalAccepted))}
            >
              <LinearGradient
                colors={[theme.colors.primary, theme.colors.primaryPressed]}
                style={styles.nextBtnGrad}
                start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}
              >
                <Text style={styles.nextBtnText}>
                  {loading ? tr("Submitting...") : step === 2 ? tr("Submit Application") : tr("Continue")}
                </Text>
                <Icon name={step === 2 ? "send" : "arrow-right"} size={18} color={theme.colors.white} />
              </LinearGradient>
            </Pressable>
          </View>
        </ScrollView>
      </View>

      <Modal visible={showCnicNotice} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setShowCnicNotice(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Pressable style={styles.modalClose} onPress={() => router.back()}>
              <Icon name="x" size={20} color={theme.colors.text} />
            </Pressable>
            <View style={styles.modalIconWrap}>
              <Icon name="alert-circle" size={36} color={theme.colors.primary} />
            </View>
            <Text style={[styles.modalTitle, localizedText]}>{tr("Important Notice")}</Text>
            <Text style={styles.modalBody}>
              {tr("Please add all your information exactly as it appears on your CNIC and other legal documents. False or incorrect details will lead to rejection of your application and may result in a permanent ban.")}
            </Text>
            <Pressable
              style={styles.modalOkBtn}
              onPress={() => setShowCnicNotice(false)}
            >
              <LinearGradient
                colors={[theme.colors.primary, theme.colors.primaryPressed]}
                style={styles.modalOkGrad}
                start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}
              >
                <Text style={[styles.modalOkText, localizedText]}>{tr("I Understand, Continue")}</Text>
                <Icon name="arrow-right" size={18} color={theme.colors.white} />
              </LinearGradient>
            </Pressable>
          </View>
        </View>
      </Modal>

      <OtpModal
        visible={showOtp}
        title={tr("Phone Verification")}
        subtitle={tr("If these details are eligible, a verification code will arrive. If you already have an account, sign in instead.")}
        hint={otpHint}
        onVerify={async (code: string) => {
          const res = await verifyOtpAndLogin(form.phone, code, true, "registration", "provider");
          if (!res.success) {
            Alert.alert(tr("Invalid Code"), tr(apiErrorToMessage(res.error, "The code you entered is incorrect. Check the code shown above.")));
            return;
          }

          if (!res.registrationToken) {
            Alert.alert(tr("Verification Failed"), tr("Phone verification could not be completed. Please request a new code."));
            return;
          }

          setRegistrationToken(res.registrationToken);
          setOtpVerified(true);
          setShowOtp(false);
          setOtpHint("");
        }}
        onResend={async () => {
          const res = await sendOtp(form.phone, "registration", "provider", form.email || undefined);
          if (!res.success || res.error) throw new Error(res.error || res.message || "Unable to resend OTP");
          if (__DEV__) setOtpHint(res.code || "");
        }}
        onCancel={() => setShowOtp(false)}
      />

      <SuccessModal
        visible={showSuccess}
        title={tr("Application Submitted!")}
        subtitle={tr("Your provider registration is under review. Our team will verify your documents and approve your account within 24-48 hours.")}
        primaryAction={{
          label: tr("Go to Home"),
          onPress: () => router.replace("/(provider)/(tabs)/dashboard"),
        }}
        secondaryAction={{ label: tr("Back to Login"), onPress: () => router.replace("/auth/welcome") }}
        onClose={() => router.replace("/auth/welcome")}
      />
    </KeyboardAvoidingView>
  );
}

const createStyles = (theme: AthooTheme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  rowReverse: { flexDirection: "row-reverse" },
  headerGrad: { paddingHorizontal: redesign.layout.horizontalPadding, paddingBottom: 24 },
  backBtn: {
    width: redesign.control.iconButtonSize,
    height: redesign.control.iconButtonSize,
    borderRadius: theme.radius.md,
    backgroundColor: "rgba(255,255,255,0.09)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 8,
    marginTop: 8,
  },
  providerBrandRow: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 12 },
  providerBrandIcon: { width: 52, height: 52, borderRadius: 16, backgroundColor: theme.colors.white, borderWidth: 1, borderColor: "rgba(255,255,255,0.42)" },
  providerBrandName: { ...theme.typography.h3, color: theme.colors.white, letterSpacing: -0.3 },
  providerBrandCaption: { marginTop: 2, ...theme.typography.caption, color: "rgba(255,255,255,0.76)" },
  headerTitle: { ...theme.typography.h1, color: theme.colors.white, letterSpacing: -0.45 },
  headerSubtitle: { ...theme.typography.body, color: "rgba(255,255,255,0.82)", marginTop: 4, marginBottom: 16 },
  stepsRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: 2 },
  stepItem: { alignItems: "center", gap: 4 },
  stepCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "rgba(255,255,255,0.12)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  stepActive: { backgroundColor: theme.colors.white, borderColor: "rgba(255,255,255,0.55)" },
  stepDone: { backgroundColor: theme.colors.success },
  stepLabel: { ...theme.typography.caption, color: "rgba(255,255,255,0.62)", fontFamily: theme.typography.label.fontFamily },
  stepLabelActive: { color: theme.colors.white },
  stepLine: { flex: 1, height: 2, backgroundColor: "rgba(255,255,255,0.14)", marginBottom: 13 },
  stepLineDone: { backgroundColor: theme.colors.success },
  scroll: { flex: 1 },
  scrollContent: { width: "100%", maxWidth: redesign.layout.maxContentWidth, alignSelf: "center", paddingHorizontal: redesign.layout.horizontalPadding, paddingTop: 20, paddingBottom: 92 },
  formSection: { gap: redesign.layout.fieldGap, backgroundColor: theme.colors.surface, borderRadius: theme.radius.xl, padding: 18, borderWidth: redesign.visual.cardBorderWidth, borderColor: theme.colors.border, ...theme.shadows.sm },
  formSectionTitle: {
    ...theme.typography.h3,
    color: theme.colors.text,
    marginTop: 6,
    marginBottom: 4,
  },
  inputGroup: { gap: 7 },
  label: { ...theme.typography.label, color: theme.colors.text },
  inputWrapper: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: theme.colors.input,
    borderRadius: theme.radius.md,
    paddingHorizontal: 14,
    minHeight: redesign.control.standardHeight,
    borderWidth: redesign.visual.inputBorderWidth,
    borderColor: theme.colors.border,
  },
  input: { flex: 1, ...theme.typography.bodyLg, color: theme.colors.text, paddingVertical: 0 },
  charCount: { fontSize: 10, color: theme.colors.textMuted, alignSelf: "flex-end" },
  verifiedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: theme.colors.success + "10",
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.success + "28",
  },
  verifiedText: { fontSize: 13, fontWeight: "600", color: theme.colors.success },
  sendOtpBtn: {
    backgroundColor: theme.colors.premiumSoft,
    borderRadius: theme.radius.md,
    minHeight: redesign.control.standardHeight,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: theme.colors.secondary + "66",
  },
  sendOtpText: { ...theme.typography.body, fontFamily: theme.typography.label.fontFamily, color: theme.colors.secondary },
  servicesGrid: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
  serviceChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: theme.dark ? "rgba(255,255,255,0.04)" : theme.colors.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.dark ? "rgba(148,163,184,0.16)" : theme.colors.border,
  },
  serviceChipText: { fontSize: 12, fontWeight: "600", color: theme.colors.textSecondary },
  infoBox: {
    flexDirection: "row",
    gap: 10,
    backgroundColor: theme.colors.infoSoft,
    borderRadius: 13,
    padding: 11,
    borderWidth: 1,
    borderColor: theme.colors.primary + "22",
  },
  infoText: { flex: 1, fontSize: 12, color: theme.colors.textSecondary, lineHeight: 18 },
  docItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.md,
    padding: 12,
    borderWidth: 1,
    borderColor: theme.dark ? "rgba(148,163,184,0.16)" : theme.colors.border,
  },
  docItemUploaded: { borderColor: theme.colors.success, backgroundColor: theme.colors.success + "05" },
  docIconBox: {
    width: 42, height: 42, borderRadius: 12,
    alignItems: "center", justifyContent: "center", overflow: "hidden",
  },
  docThumb: { width: 42, height: 42, borderRadius: 10, resizeMode: "cover" },
  docLabelRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  docLabel: { fontSize: 14, fontWeight: "700", color: theme.colors.text },
  docRequired: { fontSize: 9, fontWeight: "700", color: theme.colors.danger, backgroundColor: theme.colors.danger + "15", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 10 },
  docStatus: { fontSize: 11, color: theme.colors.textSecondary, marginTop: 2 },
  docHint: { fontSize: 11, color: theme.colors.textSecondary, marginTop: 2 },
  docCheck: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  docCheckDone: { backgroundColor: theme.colors.success },
  validityCard: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 16,
    padding: 14,
    marginBottom: 14,
    backgroundColor: theme.colors.surfaceAlt,
    gap: 10,
  },
  validityHint: {
    fontSize: 12,
    lineHeight: 18,
    color: theme.colors.textSecondary,
  },
  policeBox: {
    flexDirection: "row",
    gap: 12,
    backgroundColor: theme.colors.surfaceAlt,
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: theme.colors.primary + "25",
    marginTop: 4,
  },
  policeTitle: { fontSize: 14, fontWeight: "700", color: theme.colors.text, marginBottom: 4 },
  policeText: { fontSize: 12, color: theme.colors.textSecondary, lineHeight: 18 },
  reviewCard: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.xl,
    padding: 20,
    alignItems: "center",
    gap: 14,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  reviewIconCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: theme.colors.primary + "30",
  },
  reviewTitle: { fontSize: 18, fontWeight: "800", color: theme.colors.text, textAlign: "center" },
  reviewText: { fontSize: 13, color: theme.colors.textSecondary, textAlign: "center", lineHeight: 20 },
  reviewChecklist: { width: "100%", gap: 10 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  checkCircle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: theme.colors.primary + "30",
  },
  checkText: { fontSize: 13, color: theme.colors.textSecondary },
  reviewSummary: { width: "100%", backgroundColor: theme.colors.background, borderRadius: 14, padding: 14, gap: 8 },
  reviewSummaryTitle: { fontSize: 13, fontWeight: "700", color: theme.colors.text, marginBottom: 4 },
  summaryRow: { flexDirection: "row", justifyContent: "space-between" },
  summaryKey: { fontSize: 12, color: theme.colors.textSecondary },
  summaryVal: { fontSize: 12, fontWeight: "700", color: theme.colors.text },
  footer: { marginTop: 20 },
  nextBtn: { borderRadius: theme.radius.md, overflow: "hidden", ...theme.shadows.sm },
  nextBtnGrad: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, minHeight: redesign.control.largeHeight },
  nextBtnText: { ...theme.typography.bodyLg, fontFamily: theme.typography.h3.fontFamily, color: theme.colors.white },
  btnDisabled: { opacity: redesign.visual.disabledOpacity },
  declarationBox: {
    marginHorizontal: 2,
    marginTop: 12,
    backgroundColor: theme.colors.warningSoft,
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    borderColor: theme.colors.warning,
  },
  declarationRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: theme.colors.primary,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  checkboxChecked: { backgroundColor: theme.colors.primary },
  declarationText: { flex: 1, fontSize: 12, color: theme.colors.text, lineHeight: 18 },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  modalCard: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.xl,
    padding: 24,
    width: "100%",
    maxWidth: 380,
    alignItems: "center",
  },
  modalClose: { position: "absolute", top: 12, right: 12, padding: 6 },
  modalIconWrap: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: theme.colors.infoSoft,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 16,
  },
  modalTitle: { fontSize: 20, fontWeight: "800", color: theme.colors.text, marginBottom: 8 },
  modalBody: {
    fontSize: 14,
    color: theme.colors.textSecondary,
    textAlign: "center",
    lineHeight: 21,
    marginBottom: 20,
  },
  modalOkBtn: { width: "100%", borderRadius: 12, overflow: "hidden" },
  modalOkGrad: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 14,
    gap: 8,
  },
  modalOkText: { color: theme.colors.white, fontWeight: "700", fontSize: 15 },
});
