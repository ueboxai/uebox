#include "UAL_ActorCommands.h"
#include "UAL_CommandUtils.h"
#include "UAL_ScopedTransaction.h"
#include "Components/StaticMeshComponent.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "Engine/Level.h"
#include "Engine/World.h"
#include "Materials/MaterialInterface.h"
#include "Engine/StaticMesh.h"
#include "Engine/StaticMeshActor.h"
#include "EngineUtils.h"
#include "LevelUtils.h"
#include "Misc/PackageName.h"

namespace UAL_MeshActors
{
static UStaticMesh* MeshOf(AStaticMeshActor* Actor)
{
	if (!IsValid(Actor) || Actor->GetClass() != AStaticMeshActor::StaticClass()) return nullptr;
	auto* Component = Actor->GetStaticMeshComponent();
	return IsValid(Component) ? Component->GetStaticMesh() : nullptr;
}

static bool Editable(AStaticMeshActor* Actor, UWorld* World)
{
	return MeshOf(Actor) && Actor->GetLevel() == World->GetCurrentLevel() &&
		!Actor->IsPackageExternal() && !Actor->GetAttachParentActor() && !Actor->IsLockLocation() &&
		!FLevelUtils::IsLevelLocked(Actor) && !Actor->IsHidden() && !Actor->IsHiddenEd() &&
		Actor->GetStaticMeshComponent()->GetVisibleFlag();
}
}

// Work on the editor's loaded actors only. No asset loads, selection changes or full-world JSON.
void FUAL_ActorCommands::FindMeshActors(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	UWorld* World = UAL_CommandUtils::GetTargetWorld();
	FString Mesh, Near;
	int32 Limit = 10;
	Payload->TryGetNumberField(TEXT("limit"), Limit);
	Payload->TryGetStringField(TEXT("near"), Near);
	if (!World || !Payload->TryGetStringField(TEXT("mesh"), Mesh) || Mesh.IsEmpty() || Limit < 1 || Limit > 50)
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Expected editor world, mesh and limit 1..50"));
		return;
	}
	AActor* Anchor = nullptr;
	if (!Near.IsEmpty())
	{
		for (TActorIterator<AActor> It(World); It; ++It)
		{
			if (It->GetPathName() != Near && It->GetActorLabel() != Near && It->GetClass()->GetName() != Near) continue;
			if (Anchor)
			{
				UAL_CommandUtils::SendError(RequestId, 409, TEXT("Ambiguous origin. Use a unique actor path."));
				return;
			}
			Anchor = *It;
		}
		if (!Anchor)
		{
			UAL_CommandUtils::SendError(RequestId, 404, TEXT("Origin not found. Use an exact actor label, class or path."));
			return;
		}
	}
	const FVector Origin = Anchor ? Anchor->GetActorLocation() : FVector::ZeroVector;
	TArray<AStaticMeshActor*> Actors;
	for (TActorIterator<AStaticMeshActor> It(World); It; ++It)
	{
		auto* Asset = UAL_MeshActors::MeshOf(*It);
		if (Asset && (Asset->GetName() == Mesh || Asset->GetPathName() == Mesh || Asset->GetOutermost()->GetName() == Mesh))
			Actors.Add(*It);
	}
	Actors.Sort([Origin](const AStaticMeshActor& A, const AStaticMeshActor& B)
	{
		const double DA = FVector::DistSquared(Origin, A.GetActorLocation());
		const double DB = FVector::DistSquared(Origin, B.GetActorLocation());
		return DA == DB ? A.GetPathName() < B.GetPathName() : DA < DB;
	});
	auto Result = MakeShared<FJsonObject>();
	if (Anchor) Result->SetObjectField(TEXT("origin"), UAL_CommandUtils::BuildActorInfoWithOptions(Anchor, true, false));
	Result->SetNumberField(TEXT("total"), Actors.Num());
	TArray<TSharedPtr<FJsonValue>> Rows;
	for (int32 Index = 0; Index < FMath::Min(Limit, Actors.Num()); ++Index)
	{
		auto* Actor = Actors[Index];
		auto Row = UAL_CommandUtils::BuildActorInfoWithOptions(Actor, true, false);
		Row->SetStringField(TEXT("path"), Actor->GetPathName());
		Row->SetStringField(TEXT("mesh"), UAL_MeshActors::MeshOf(Actor)->GetPathName());
		Row->SetNumberField(TEXT("distance_cm"), FVector::Distance(Origin, Actor->GetActorLocation()));
		Row->SetBoolField(TEXT("replaceable"), UAL_MeshActors::Editable(Actor, World));
		TArray<TSharedPtr<FJsonValue>> Materials;
		for (auto* Material : Actor->GetStaticMeshComponent()->GetMaterials())
			Materials.Add(MakeShared<FJsonValueString>(GetPathNameSafe(Material)));
		Row->SetArrayField(TEXT("materials"), Materials);
		Rows.Add(MakeShared<FJsonValueObject>(Row));
	}
	Result->SetArrayField(TEXT("actors"), Rows);
	UAL_CommandUtils::SendResponse(RequestId, 200, Result);
}

void FUAL_ActorCommands::ReplaceMeshActors(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	UWorld* World = UAL_CommandUtils::GetTargetWorld();
	FString Asset, Mesh;
	const TArray<TSharedPtr<FJsonValue>>* Paths = nullptr;
	const int32 Max = UAL_CommandUtils::GetMaxBatchCreate();
	if (!World || !GEditor || GEditor->PlayWorld || !Payload->TryGetStringField(TEXT("blueprint_path"), Asset) ||
		!Asset.StartsWith(TEXT("/Game/")) || !FPackageName::IsValidLongPackageName(Asset) ||
		!Payload->TryGetStringField(TEXT("mesh"), Mesh) || !Payload->TryGetArrayField(TEXT("paths"), Paths) ||
		!Paths || Paths->Num() < 1 || Paths->Num() > 50 || (Max > 0 && Paths->Num() > Max))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Expected editor mode, Blueprint package, mesh and bounded actor paths"));
		return;
	}
	auto* BP = LoadObject<UBlueprint>(nullptr, *(Asset + TEXT(".") + FPackageName::GetLongPackageAssetName(Asset)));
	if (!BP || !BP->GeneratedClass || !BP->GeneratedClass->IsChildOf(AActor::StaticClass()) ||
		BP->GeneratedClass->HasAnyClassFlags(CLASS_Abstract) || (BP->Status != BS_UpToDate && BP->Status != BS_UpToDateWithWarnings))
	{
		UAL_CommandUtils::SendError(RequestId, 409, TEXT("Compile the Actor Blueprint successfully first."));
		return;
	}
	TMap<FString, AStaticMeshActor*> Candidates;
	for (TActorIterator<AStaticMeshActor> It(World); It; ++It)
	{
		auto* Found = UAL_MeshActors::MeshOf(*It);
		if (Found && Found->GetPathName() == Mesh) Candidates.Add(It->GetPathName(), *It);
	}
	TArray<AStaticMeshActor*> Originals;
	for (const auto& Item : *Paths)
	{
		auto* Actor = Candidates.FindRef(Item->AsString());
		TArray<AActor*> Children;
		if (Actor) Actor->GetAttachedActors(Children);
		if (!UAL_MeshActors::Editable(Actor, World) || Children.Num() || Originals.Contains(Actor))
		{
			UAL_CommandUtils::SendError(RequestId, 409, TEXT("Duplicate, changed, attached, locked, hidden or out of level. Recheck: ") + Item->AsString());
			return;
		}
		Originals.Add(Actor);
	}

	FUAL_ScopedTransaction Transaction(UAL_CommandUtils::LText(TEXT("原位替换静态网格体"), TEXT("Replace static mesh actors")));
	FActorSpawnParameters Params;
	Params.OverrideLevel = World->GetCurrentLevel();
	Params.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	TArray<AActor*> Created;
	for (auto* Original : Originals)
	{
		const FTransform Transform = Original->GetActorTransform();
		auto* NewActor = World->SpawnActor(BP->GeneratedClass, &Transform, Params);
		if (IsValid(NewActor)) Created.Add(NewActor);
		if (!IsValid(NewActor) || !NewActor->GetActorTransform().Equals(Transform, 0.001))
		{
			for (auto* Actor : Created) if (IsValid(Actor)) Actor->Destroy();
			Transaction.Cancel();
			UAL_CommandUtils::SendError(RequestId, 409, TEXT("Could not preserve transforms. Inspect the level before retrying."));
			return;
		}
	}

	for (auto* Original : Originals)
	{
		auto* Component = Original->GetStaticMeshComponent();
		Original->Modify();
		Component->Modify();
		Original->SetActorHiddenInGame(true);
		Original->SetActorEnableCollision(false);
		Component->SetVisibility(false);
		Component->SetCollisionEnabled(ECollisionEnabled::NoCollision);
	}
	auto Result = MakeShared<FJsonObject>();
	TArray<TSharedPtr<FJsonValue>> Rows;
	int32 Failed = 0;
	for (int32 Index = 0; Index < Originals.Num(); ++Index)
	{
		auto* Original = Originals[Index];
		auto* Component = Original->GetStaticMeshComponent();
		auto* Actor = Created[Index];
		auto Row = UAL_CommandUtils::BuildActorInfoWithOptions(Actor, true, false);
		Row->SetStringField(TEXT("path"), Actor->GetPathName());
		Row->SetStringField(TEXT("original"), Original->GetPathName());
		const bool bHidden = Original->IsHidden() && !Component->GetVisibleFlag();
		const bool bCollisionOff = !Original->GetActorEnableCollision() && Component->GetCollisionEnabled() == ECollisionEnabled::NoCollision;
		const bool bMatched = Actor->GetActorTransform().Equals(Original->GetActorTransform(), 0.001);
		Row->SetBoolField(TEXT("original_hidden"), bHidden);
		Row->SetBoolField(TEXT("original_collision_off"), bCollisionOff);
		Row->SetBoolField(TEXT("transform_matches"), bMatched);
		if (!bHidden || !bCollisionOff || !bMatched) ++Failed;
		Rows.Add(MakeShared<FJsonValueObject>(Row));
	}
	Result->SetArrayField(TEXT("actors"), Rows);
	Result->SetNumberField(TEXT("failed_count"), Failed);
	Result->SetStringField(TEXT("level"), World->GetCurrentLevel()->GetOutermost()->GetName());
	Result->SetBoolField(TEXT("dirty"), World->GetCurrentLevel()->GetOutermost()->IsDirty());
	UAL_CommandUtils::SendResponse(RequestId, 200, Result);
}
