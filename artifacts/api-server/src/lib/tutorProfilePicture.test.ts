import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  approvedProfilePictureUrl,
  detectImageMimeType,
  profilePictureDecision,
  ProfilePictureError,
  profilePictureProposal,
  safeResolveUploadPath,
  serializeProfilePicture,
  type ProfilePictureState,
} from "./tutorProfilePicture";

describe("tutorProfilePicture domain logic", () => {
  it("detects valid JPEG, PNG, and WebP magic bytes and rejects non-images/SVG", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const webp = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "binary");
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const text = Buffer.from("not an image file at all");

    assert.equal(detectImageMimeType(jpeg), "image/jpeg");
    assert.equal(detectImageMimeType(png), "image/png");
    assert.equal(detectImageMimeType(webp), "image/webp");
    assert.equal(detectImageMimeType(svg), null);
    assert.equal(detectImageMimeType(text), null);
    assert.equal(detectImageMimeType(Buffer.alloc(4)), null);
  });

  it("blocks path traversal in safeResolveUploadPath", () => {
    const root = path.resolve("/tmp/scholix-uploads-test");
    assert.equal(safeResolveUploadPath(root, "../secret.txt"), null);
    assert.equal(safeResolveUploadPath(root, "/etc/passwd"), null);
    assert.equal(safeResolveUploadPath(root, "nested/photo.jpg"), null);
    assert.equal(safeResolveUploadPath(root, "profile-pic-1-abc.jpg"), path.join(root, "profile-pic-1-abc.jpg"));
  });

  it("keeps public profilePictureUrl null while pending, and publishes only after admin approval", () => {
    const base: ProfilePictureState = {
      id: 42,
      userId: 100,
      profilePicturePath: null,
      profilePictureMimeType: null,
      pendingProfilePicturePath: null,
      pendingProfilePictureMimeType: null,
      profilePictureReviewStatus: "none",
      profilePictureReviewNotes: null,
      profilePictureSubmittedAt: null,
    };

    const proposal = profilePictureProposal("profile-pic-42-1.jpg", "image/jpeg", base.profilePictureSubmittedAt);
    const pendingState: ProfilePictureState = { ...base, ...proposal };

    // Pending photo must NOT be exposed as the public profilePictureUrl
    const serializedPending = serializeProfilePicture(pendingState);
    assert.equal(serializedPending.profilePictureUrl, null);
    assert.equal(serializedPending.hasPendingProfilePicture, true);
    assert.equal(serializedPending.profilePictureReviewStatus, "pending");

    // Admin approves
    const approved = profilePictureDecision(pendingState, {
      action: "approve",
      expectedSubmittedAt: pendingState.profilePictureSubmittedAt!,
    });
    assert.deepEqual(approved.filesToDelete, []);
    const approvedState: ProfilePictureState = { ...pendingState, ...approved.updates };
    const serializedApproved = serializeProfilePicture(approvedState);
    assert.equal(
      serializedApproved.profilePictureUrl,
      approvedProfilePictureUrl(42, "profile-pic-42-1.jpg"),
    );
    assert.equal(serializedApproved.hasPendingProfilePicture, false);
    assert.equal(serializedApproved.profilePictureReviewStatus, "approved");

    // Uploading a replacement keeps the previously approved photo published until approved
    const replacement = profilePictureProposal("profile-pic-42-2.png", "image/png", approvedState.profilePictureSubmittedAt);
    const replacementPending: ProfilePictureState = { ...approvedState, ...replacement };
    assert.equal(
      serializeProfilePicture(replacementPending).profilePictureUrl,
      approvedProfilePictureUrl(42, "profile-pic-42-1.jpg"),
    );
    assert.equal(serializeProfilePicture(replacementPending).hasPendingProfilePicture, true);

    // Rejecting replacement keeps old approved photo and deletes only the rejected pending file
    const rejected = profilePictureDecision(replacementPending, {
      action: "reject",
      expectedSubmittedAt: replacementPending.profilePictureSubmittedAt!,
      notes: "Too blurry",
    });
    assert.deepEqual(rejected.filesToDelete, ["profile-pic-42-2.png"]);
    const afterReject: ProfilePictureState = { ...replacementPending, ...rejected.updates };
    assert.equal(afterReject.profilePicturePath, "profile-pic-42-1.jpg");
    assert.equal(afterReject.profilePictureReviewStatus, "rejected");
    assert.equal(afterReject.profilePictureReviewNotes, "Too blurry");
  });

  it("rejects stale expectedSubmittedAt with 409 Conflict", () => {
    const submittedAt = new Date("2026-12-23T01:00:00.000Z");
    const pendingState: ProfilePictureState = {
      id: 7,
      userId: 11,
      profilePicturePath: null,
      profilePictureMimeType: null,
      pendingProfilePicturePath: "profile-pic-7-1.jpg",
      pendingProfilePictureMimeType: "image/jpeg",
      profilePictureReviewStatus: "pending",
      profilePictureReviewNotes: null,
      profilePictureSubmittedAt: submittedAt,
    };

    assert.throws(
      () => profilePictureDecision(pendingState, {
        action: "approve",
        expectedSubmittedAt: new Date("2026-12-23T00:59:59.000Z"),
      }),
      (err: unknown) => err instanceof ProfilePictureError && err.status === 409,
    );
  });
});
