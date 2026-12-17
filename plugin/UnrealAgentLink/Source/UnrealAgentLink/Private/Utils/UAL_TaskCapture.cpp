#include "UAL_TaskCapture.h"

#include "UAL_CommandUtils.h"
#include "UAL_SavablePackage.h"
#include "HAL/FileManager.h"
#include "Misc/Paths.h"
#include "Misc/SecureHash.h"
#include "UObject/ObjectSaveContext.h"

namespace UAL_TaskCapture
{
namespace
{
struct FFile
{
	FString Path;
	FString Backup;
	FString After;
};

struct FStep
{
	TMap<FString, FFile> Files;
	TArray<FString> Errors;
};

TMap<FString, FStep> Steps;
FString Current, Owner;
TMap<FName, FString> AgentDirty;
FDelegateHandle DirtyHandle, PreHandle, SavedHandle;

bool Relative(const FString& Filename, FString& Out)
{
	const FString Root = FPaths::ConvertRelativePathToFull(FPaths::ProjectDir());
	Out = FPaths::ConvertRelativePathToFull(Filename);
	return FPaths::MakePathRelativeTo(Out, *Root) && !Out.Contains(TEXT("..")) &&
		(Out.StartsWith(TEXT("Content/")) || Out.StartsWith(TEXT("Source/")) ||
		Out.StartsWith(TEXT("Config/")) || Out == FPaths::GetCleanFilename(FPaths::GetProjectFilePath()));
}

bool ValidId(const FString& Id)
{
	FGuid Parsed;
	return Id.Len() == 32 && FGuid::ParseExact(Id, EGuidFormats::Digits, Parsed);
}

void Dirty(UPackage* Package, bool bWasDirty)
{
	if (!IsInGameThread() || !Package) return;
	const FName Name = Package->GetFName();
	// Even if an asset was already dirty, a later user edit revokes ownership.
	if (Current.IsEmpty()) AgentDirty.Remove(Name);
	else if (!bWasDirty) AgentDirty.Add(Name, Owner);
}

void BeforeSave(UObject* Object, FObjectPreSaveContext Context)
{
	if (!IsInGameThread() || Current.IsEmpty() || Context.IsCooking() || !Object) return;
	if (!Object->GetOutermost()->GetName().StartsWith(TEXT("/Game/"))) return;
	const FString Filename = Context.GetTargetFilename();
	FString Path;
	if (!Relative(Filename, Path) || Steps.FindChecked(Current).Files.Contains(Path)) return;
	if (!BeforeWrite(Filename)) return;
	// A package can also create, change or remove external bulk data.
	for (const TCHAR* Extension : { TEXT("uexp"), TEXT("ubulk"), TEXT("uptnl") })
	{
		BeforeWrite(FPaths::ChangeExtension(Filename, Extension));
	}
}

void Saved(const FString& File, UPackage* Package, FObjectPostSaveContext Context)
{
	if (!IsInGameThread() || !Package || Context.IsCooking()) return;
	AgentDirty.Remove(Package->GetFName());
	FString Path;
	if (Current.IsEmpty() || !Relative(File, Path)) return;
	FStep& Step = Steps.FindChecked(Current);
	if (!Step.Files.Contains(Path)) Step.Errors.AddUnique(Path);
}
}

void Initialize()
{
	DirtyHandle = UPackage::PackageMarkedDirtyEvent.AddStatic(&Dirty);
	PreHandle = FCoreUObjectDelegates::OnObjectPreSave.AddStatic(&BeforeSave);
	SavedHandle = UPackage::PackageSavedWithContextEvent.AddStatic(&Saved);
}

void Shutdown()
{
	UPackage::PackageMarkedDirtyEvent.Remove(DirtyHandle);
	FCoreUObjectDelegates::OnObjectPreSave.Remove(PreHandle);
	UPackage::PackageSavedWithContextEvent.Remove(SavedHandle);
	AgentDirty.Empty();
	Steps.Empty();
}

bool BeforeWrite(const FString& Filename)
{
	if (Current.IsEmpty()) return true;
	FString Path;
	if (!Relative(Filename, Path)) return true;
	FStep& Step = Steps.FindChecked(Current);
	if (Step.Files.Contains(Path)) return true;
	FFile Entry;
	Entry.Path = Path;
	const FString Target = FPaths::ConvertRelativePathToFull(Filename);
	IFileManager& Files = IFileManager::Get();
	if (Files.FileExists(*Target))
	{
		const FString Dir = FPaths::ProjectSavedDir() / TEXT("UnrealBox/TaskStaging") / Current;
		Entry.Backup = FString::FromInt(Step.Files.Num());
		const FString Dest = Dir / Entry.Backup;
		if (!Files.MakeDirectory(*Dir, true) || Files.Copy(*Dest, *Target, false) != COPY_OK)
		{
			Step.Errors.AddUnique(Path);
			return false;
		}
	}
	Step.Files.Add(Path, MoveTemp(Entry));
	return true;
}

bool Run(const FString& Id, const FString& Task, const FString& RequestId, TFunctionRef<void()> Execute)
{
	if (Id.IsEmpty()) { Execute(); return true; }
	if (!ValidId(Id) || !ValidId(Task) || !Current.IsEmpty() || (!Steps.Contains(Id) && Steps.Num() >= 64))
	{
		UAL_CommandUtils::SendError(RequestId, 409, TEXT("Task snapshot unavailable. Reconnect and check the editor."));
		return false;
	}
	// Check on the game thread immediately before the write. Never silently
	// save a user's unfinished work, including edits to an agent-dirty package.
	const FUAL_DestructiveOpDirty Pending = UAL_DirtyPackagesForDestructiveOp();
	TArray<FString> Unknown = Pending.Savable;
	Unknown.Append(Pending.Unsavable);
	for (const FString& Name : Unknown)
	{
		if (AgentDirty.FindRef(FName(*Name)) != Task)
		{
			UAL_CommandUtils::SendError(RequestId, 409, TEXT("Unsaved changes outside this task. Save or review them first: ") + Name);
			return false;
		}
	}
	TGuardValue<FString> Guard(Current, Id);
	TGuardValue<FString> TaskGuard(Owner, Task);
	FStep& Step = Steps.FindOrAdd(Id);
	Execute();
	for (TPair<FString, FFile>& Pair : Step.Files)
	{
		FFile& File = Pair.Value;
		const FString Target = FPaths::ProjectDir() / File.Path;
		File.After.Reset();
		if (IFileManager::Get().FileExists(*Target))
		{
			const FMD5Hash Hash = FMD5Hash::HashFile(*Target);
			if (!Hash.IsValid()) Step.Errors.AddUnique(File.Path);
			else File.After = LexToString(Hash);
		}
	}
	return true;
}

void Receipt(const TSharedPtr<FJsonObject>& Payload, const FString& RequestId)
{
	FString Id;
	Payload->TryGetStringField(TEXT("id"), Id);
	FStep Step;
	if (!Id.IsEmpty() && Current.IsEmpty() && ValidId(Id)) Steps.RemoveAndCopyValue(Id, Step);
	TArray<TSharedPtr<FJsonValue>> Files;
	for (const TPair<FString, FFile>& Pair : Step.Files)
	{
		const FFile& File = Pair.Value;
		if (File.Backup.IsEmpty() && File.After.IsEmpty()) continue;
		TSharedPtr<FJsonObject> Row = MakeShared<FJsonObject>();
		Row->SetStringField(TEXT("path"), File.Path);
		Row->SetStringField(TEXT("backup"), File.Backup);
		Row->SetStringField(TEXT("after"), File.After);
		Files.Add(MakeShared<FJsonValueObject>(Row));
	}
	TArray<TSharedPtr<FJsonValue>> Errors;
	for (const FString& Path : Step.Errors) Errors.Add(MakeShared<FJsonValueString>(Path));
	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetNumberField(TEXT("version"), 1);
	Result->SetArrayField(TEXT("files"), Files);
	Result->SetArrayField(TEXT("errors"), Errors);
	UAL_CommandUtils::SendResponse(RequestId, 200, Result);
}
}
