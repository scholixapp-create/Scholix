import { useEffect, useState } from "react";

type TutorAvatarSize = "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<TutorAvatarSize, string> = {
  sm: "w-10 h-10 text-xs",
  md: "w-12 h-12 text-sm",
  lg: "w-16 h-16 text-xl",
  xl: "w-20 h-20 text-2xl",
};

export interface TutorAvatarProps {
  firstName?: string | null;
  lastName?: string | null;
  profilePictureUrl?: string | null;
  size?: TutorAvatarSize;
  variant?: "soft" | "solid";
  className?: string;
}

export default function TutorAvatar({
  firstName,
  lastName,
  profilePictureUrl,
  size = "md",
  variant = "soft",
  className = "",
}: TutorAvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [profilePictureUrl]);

  const initials = `${firstName?.[0] ?? ""}${lastName?.[0] ?? ""}`.toUpperCase() || "?";
  const fullName = `${firstName ?? ""} ${lastName ?? ""}`.trim() || "Tutor";
  const fallbackBg = variant === "solid"
    ? "bg-primary text-white"
    : "bg-primary/10 text-primary";

  if (profilePictureUrl && !failed) {
    return (
      <img
        src={profilePictureUrl}
        alt={`${fullName} profile photo`}
        onError={() => setFailed(true)}
        className={`${SIZE_CLASSES[size]} rounded-full object-cover shrink-0 border border-border/60 bg-muted ${className}`}
      />
    );
  }

  return (
    <div
      className={`${SIZE_CLASSES[size]} rounded-full ${fallbackBg} flex items-center justify-center shrink-0 font-bold ${className}`}
      aria-label={`${fullName} avatar`}
    >
      {initials}
    </div>
  );
}
